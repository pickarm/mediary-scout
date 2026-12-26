package engine

import (
	"slices"
	"strconv"
	"strings"
	"sync"
	"unicode"
)

// TrigramIndex 是面向媒体作品检索的内存倒排索引。
// 支持中文 1-gram/2-gram、英文数字 2-gram/3-gram 以及 TMDB ID 精确匹配。
// 所有 gram 均无损压缩进单个 uint64（每个 Unicode 码位占 21 位），零冲突且无字符串拼接分配。
type TrigramIndex struct {
	mu        sync.RWMutex
	docToID   map[string]uint32
	idToDoc   []string
	freeIDs   []uint32
	docGrams  [][]uint64
	docTMDB   []int
	postings  map[uint64][]uint32
	tmdbIndex map[int][]uint32
	size      int
}

// intersectBufPool 复用求交集时的临时切片，降低高频查询的 GC 压力。
var intersectBufPool = sync.Pool{
	New: func() any {
		b := make([]uint32, 0, 64)
		return &b
	},
}

// NewTrigramIndex 创建一个新的内存倒排索引。
func NewTrigramIndex() *TrigramIndex {
	return &TrigramIndex{
		docToID:   make(map[string]uint32),
		postings:  make(map[uint64][]uint32),
		tmdbIndex: make(map[int][]uint32),
	}
}

// Upsert 插入或更新一条文档的倒排记录与 TMDB ID 映射。
func (idx *TrigramIndex) Upsert(docID string, tmdbID int, fields ...string) {
	if docID == "" {
		return
	}
	grams := extractIndexGrams(fields)

	idx.mu.Lock()
	defer idx.mu.Unlock()

	internalID, exists := idx.docToID[docID]
	if exists {
		idx.removeLocked(internalID)
	} else {
		if n := len(idx.freeIDs); n > 0 {
			internalID = idx.freeIDs[n-1]
			idx.freeIDs = idx.freeIDs[:n-1]
			idx.idToDoc[internalID] = docID
			idx.docGrams[internalID] = nil
			idx.docTMDB[internalID] = 0
		} else {
			internalID = uint32(len(idx.idToDoc))
			idx.idToDoc = append(idx.idToDoc, docID)
			idx.docGrams = append(idx.docGrams, nil)
			idx.docTMDB = append(idx.docTMDB, 0)
		}
		idx.docToID[docID] = internalID
	}

	idx.docGrams[internalID] = grams
	for _, g := range grams {
		idx.postings[g] = insertSortedUint32(idx.postings[g], internalID)
	}
	idx.docTMDB[internalID] = tmdbID
	if tmdbID > 0 {
		idx.tmdbIndex[tmdbID] = insertSortedUint32(idx.tmdbIndex[tmdbID], internalID)
	}
	idx.size++
}

// Delete 从索引中彻底删除指定文档并回收内部槽位。
func (idx *TrigramIndex) Delete(docID string) {
	idx.mu.Lock()
	defer idx.mu.Unlock()

	internalID, exists := idx.docToID[docID]
	if !exists {
		return
	}
	idx.removeLocked(internalID)
	delete(idx.docToID, docID)
	idx.idToDoc[internalID] = ""
	idx.freeIDs = append(idx.freeIDs, internalID)
}

func (idx *TrigramIndex) removeLocked(internalID uint32) {
	oldGrams := idx.docGrams[internalID]
	for _, g := range oldGrams {
		list := idx.postings[g]
		if len(list) == 0 {
			continue
		}
		updated := removeSortedUint32(list, internalID)
		if len(updated) == 0 {
			delete(idx.postings, g)
		} else {
			idx.postings[g] = updated
		}
	}
	idx.docGrams[internalID] = nil

	if oldTMDB := idx.docTMDB[internalID]; oldTMDB > 0 {
		list := idx.tmdbIndex[oldTMDB]
		updated := removeSortedUint32(list, internalID)
		if len(updated) == 0 {
			delete(idx.tmdbIndex, oldTMDB)
		} else {
			idx.tmdbIndex[oldTMDB] = updated
		}
		idx.docTMDB[internalID] = 0
	}
	idx.size--
}

// Size 返回当前有效文档数量。
func (idx *TrigramIndex) Size() int {
	idx.mu.RLock()
	n := idx.size
	idx.mu.RUnlock()
	return n
}

// Search 执行倒排检索并按内部插入序返回命中的 docID 列表。
// 当 query 是纯正整数时，优先精确匹配 TMDB ID，同时兼容文本关键词检索。
// limit <= 0 时返回全部命中。
func (idx *TrigramIndex) Search(query string, limit int) []string {
	q := strings.TrimSpace(query)
	if q == "" {
		return nil
	}

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	if idx.size == 0 {
		return nil
	}

	// 检查是否为纯正整数，优先命中 TMDB ID 精确索引。
	var tmdbHits []uint32
	if isAllDigits(q) {
		if id, err := strconv.Atoi(q); err == nil && id > 0 {
			tmdbHits = idx.tmdbIndex[id]
		}
	}

	// 文本 gram 求交集。
	var textHits []uint32
	qBufPtr := intersectBufPool.Get().(*[]uint32)
	qBuf := (*qBufPtr)[:0]
	defer func() {
		*qBufPtr = qBuf[:0]
		intersectBufPool.Put(qBufPtr)
	}()

	var stackGrams [32]uint64
	grams := extractQueryGrams(q, stackGrams[:0])
	if len(grams) > 0 {
		var stackLists [32][]uint32
		lists := stackLists[:0]
		allPresent := true
		for _, g := range grams {
			p := idx.postings[g]
			if len(p) == 0 {
				allPresent = false
				break
			}
			lists = append(lists, p)
		}
		if allPresent && len(lists) > 0 {
			textHits = intersectSortedLists(lists, qBuf)
			qBuf = textHits
		}
	}

	if len(tmdbHits) == 0 && len(textHits) == 0 {
		return nil
	}

	capOut := len(tmdbHits) + len(textHits)
	if limit > 0 && capOut > limit {
		capOut = limit
	}
	out := make([]string, 0, capOut)

	// 先追加 TMDB 精确命中。
	for _, internalID := range tmdbHits {
		out = append(out, idx.idToDoc[internalID])
		if limit > 0 && len(out) >= limit {
			return out
		}
	}

	// 再追加文本命中（若同时命中 TMDB ID 则跳过重复）。
	for _, internalID := range textHits {
		if len(tmdbHits) > 0 && containsSortedUint32(tmdbHits, internalID) {
			continue
		}
		out = append(out, idx.idToDoc[internalID])
		if limit > 0 && len(out) >= limit {
			return out
		}
	}
	return out
}

// pack1/pack2/pack3 将 1~3 个非零 Unicode 码位无损打包进单个 uint64。
// Unicode 最大码位 0x10FFFF 小于 2^21，因此 3*21 = 63 位可零冲突编码。
func pack1(r1 rune) uint64 {
	return uint64(r1)
}

func pack2(r1, r2 rune) uint64 {
	return uint64(r1) | (uint64(r2) << 21)
}

func pack3(r1, r2, r3 rune) uint64 {
	return uint64(r1) | (uint64(r2) << 21) | (uint64(r3) << 42)
}

func isCJK(r rune) bool {
	return unicode.Is(unicode.Han, r) ||
		unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) ||
		unicode.Is(unicode.Hangul, r)
}

func isASCIIAlnum(r rune) bool {
	return (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9')
}

func isAllDigits(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// extractIndexGrams 从文档多个字段中抽取去重且有序的 gram 集合。
func extractIndexGrams(fields []string) []uint64 {
	var raw []uint64
	var cjkRun []rune
	var alnumRun []rune

	flushRuns := func() {
		// 中文与中日韩统一表意文字：索引 1-gram 与 2-gram。
		if len(cjkRun) > 0 {
			for i := 0; i < len(cjkRun); i++ {
				raw = append(raw, pack1(cjkRun[i]))
				if i+1 < len(cjkRun) {
					raw = append(raw, pack2(cjkRun[i], cjkRun[i+1]))
				}
			}
			cjkRun = cjkRun[:0]
		}
		// 英文与数字：索引 2-gram 与 3-gram（单字符数字/字母保留 1-gram 供短查询）。
		if len(alnumRun) > 0 {
			if len(alnumRun) == 1 {
				raw = append(raw, pack1(alnumRun[0]))
			} else {
				for i := 0; i+1 < len(alnumRun); i++ {
					raw = append(raw, pack2(alnumRun[i], alnumRun[i+1]))
				}
				for i := 0; i+2 < len(alnumRun); i++ {
					raw = append(raw, pack3(alnumRun[i], alnumRun[i+1], alnumRun[i+2]))
				}
			}
			alnumRun = alnumRun[:0]
		}
	}

	for _, field := range fields {
		var prev rune
		for _, r := range field {
			if r == 0 {
				flushRuns()
				prev = 0
				continue
			}
			r = unicode.ToLower(r)
			switch {
			case isCJK(r):
				// 若前一个字符是数字/字母，补充跨脚本 2-gram（例如“球2”或“三体2”中的“体2”）。
				if len(alnumRun) > 0 {
					last := alnumRun[len(alnumRun)-1]
					raw = append(raw, pack2(last, r))
					// 仅冲洗 alnumRun，保留 cjkRun 连续性。
					if len(alnumRun) == 1 {
						raw = append(raw, pack1(alnumRun[0]))
					} else {
						for i := 0; i+1 < len(alnumRun); i++ {
							raw = append(raw, pack2(alnumRun[i], alnumRun[i+1]))
						}
						for i := 0; i+2 < len(alnumRun); i++ {
							raw = append(raw, pack3(alnumRun[i], alnumRun[i+1], alnumRun[i+2]))
						}
					}
					alnumRun = alnumRun[:0]
				}
				cjkRun = append(cjkRun, r)
				prev = r
			case isASCIIAlnum(r):
				if len(cjkRun) > 0 {
					if prev != 0 && isCJK(prev) {
						raw = append(raw, pack2(prev, r))
					}
					for i := 0; i < len(cjkRun); i++ {
						raw = append(raw, pack1(cjkRun[i]))
						if i+1 < len(cjkRun) {
							raw = append(raw, pack2(cjkRun[i], cjkRun[i+1]))
						}
					}
					cjkRun = cjkRun[:0]
				}
				alnumRun = append(alnumRun, r)
				prev = r
			default:
				flushRuns()
				prev = 0
			}
		}
		flushRuns()
	}

	if len(raw) <= 1 {
		return raw
	}
	slices.Sort(raw)
	return slices.Compact(raw)
}

// extractQueryGrams 从查询串中抽取最具选择性的 gram 列表。
func extractQueryGrams(query string, dst []uint64) []uint64 {
	var cjkStack [16]rune
	cjkRun := cjkStack[:0]
	var alnumStack [32]rune
	alnumRun := alnumStack[:0]

	flushRuns := func() {
		if len(cjkRun) == 1 {
			dst = append(dst, pack1(cjkRun[0]))
		} else if len(cjkRun) >= 2 {
			for i := 0; i+1 < len(cjkRun); i++ {
				dst = append(dst, pack2(cjkRun[i], cjkRun[i+1]))
			}
		}
		cjkRun = cjkRun[:0]

		if len(alnumRun) == 1 {
			dst = append(dst, pack1(alnumRun[0]))
		} else if len(alnumRun) == 2 {
			dst = append(dst, pack2(alnumRun[0], alnumRun[1]))
		} else if len(alnumRun) >= 3 {
			for i := 0; i+2 < len(alnumRun); i++ {
				dst = append(dst, pack3(alnumRun[i], alnumRun[i+1], alnumRun[i+2]))
			}
		}
		alnumRun = alnumRun[:0]
	}

	var prev rune
	for _, r := range query {
		if r == 0 {
			flushRuns()
			prev = 0
			continue
		}
		r = unicode.ToLower(r)
		switch {
		case isCJK(r):
			if len(alnumRun) > 0 {
				dst = append(dst, pack2(alnumRun[len(alnumRun)-1], r))
				if len(alnumRun) == 1 {
					dst = append(dst, pack1(alnumRun[0]))
				} else if len(alnumRun) == 2 {
					dst = append(dst, pack2(alnumRun[0], alnumRun[1]))
				} else {
					for i := 0; i+2 < len(alnumRun); i++ {
						dst = append(dst, pack3(alnumRun[i], alnumRun[i+1], alnumRun[i+2]))
					}
				}
				alnumRun = alnumRun[:0]
			}
			cjkRun = append(cjkRun, r)
			prev = r
		case isASCIIAlnum(r):
			if len(cjkRun) > 0 {
				if prev != 0 && isCJK(prev) {
					dst = append(dst, pack2(prev, r))
				}
				if len(cjkRun) == 1 {
					dst = append(dst, pack1(cjkRun[0]))
				} else {
					for i := 0; i+1 < len(cjkRun); i++ {
						dst = append(dst, pack2(cjkRun[i], cjkRun[i+1]))
					}
				}
				cjkRun = cjkRun[:0]
			}
			alnumRun = append(alnumRun, r)
			prev = r
		default:
			flushRuns()
			prev = 0
		}
	}
	flushRuns()

	if len(dst) > 1 {
		slices.Sort(dst)
		dst = slices.Compact(dst)
	}
	return dst
}

// intersectSortedLists 使用最短表优先 + 原地写入策略求多个有序切片的交集。
// 当两表长度差异较大时自动切换为二分探测，避免无谓线性扫描。
func intersectSortedLists(lists [][]uint32, dst []uint32) []uint32 {
	if len(lists) == 0 {
		return dst[:0]
	}
	// 将最短的倒排表换到第 0 位，最小化后续比对基数。
	minIdx := 0
	for i := 1; i < len(lists); i++ {
		if len(lists[i]) < len(lists[minIdx]) {
			minIdx = i
		}
	}
	lists[0], lists[minIdx] = lists[minIdx], lists[0]

	dst = append(dst[:0], lists[0]...)
	if len(lists) == 1 || len(dst) == 0 {
		return dst
	}

	// 按长度升序排列其余列表，尽快收缩候选集。
	for i := 1; i < len(lists); i++ {
		best := i
		for j := i + 1; j < len(lists); j++ {
			if len(lists[j]) < len(lists[best]) {
				best = j
			}
		}
		if best != i {
			lists[i], lists[best] = lists[best], lists[i]
		}
	}

	for i := 1; i < len(lists); i++ {
		other := lists[i]
		dst = intersectTwoInPlace(dst, other)
		if len(dst) == 0 {
			return dst
		}
	}
	return dst
}

// intersectTwoInPlace 原地将 a 与 b（均严格升序）求交集写回 a。
func intersectTwoInPlace(a, b []uint32) []uint32 {
	out := 0
	if len(b) > len(a)*8 {
		// 长短悬殊时使用二分查找（下界推进）。
		lo := 0
		for _, v := range a {
			idx := lowerBoundUint32(b[lo:], v)
			lo += idx
			if lo >= len(b) {
				break
			}
			if b[lo] == v {
				a[out] = v
				out++
				lo++
			}
		}
		return a[:out]
	}
	// 常规双指针归并求交。
	i, j := 0, 0
	for i < len(a) && j < len(b) {
		av, bv := a[i], b[j]
		if av == bv {
			a[out] = av
			out++
			i++
			j++
		} else if av < bv {
			i++
		} else {
			j++
		}
	}
	return a[:out]
}

func lowerBoundUint32(s []uint32, target uint32) int {
	lo, hi := 0, len(s)
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		if s[mid] < target {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	return lo
}

func insertSortedUint32(s []uint32, v uint32) []uint32 {
	n := len(s)
	if n == 0 || s[n-1] < v {
		return append(s, v)
	}
	pos := lowerBoundUint32(s, v)
	if pos < n && s[pos] == v {
		return s
	}
	s = append(s, 0)
	copy(s[pos+1:], s[pos:])
	s[pos] = v
	return s
}

func removeSortedUint32(s []uint32, v uint32) []uint32 {
	pos := lowerBoundUint32(s, v)
	if pos >= len(s) || s[pos] != v {
		return s
	}
	copy(s[pos:], s[pos+1:])
	return s[:len(s)-1]
}

func containsSortedUint32(s []uint32, v uint32) bool {
	pos := lowerBoundUint32(s, v)
	return pos < len(s) && s[pos] == v
}

package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	// DefaultJevBaseURL 是 OpenRouter Jev 决策接口默认地址。
	DefaultJevBaseURL = "https://openrouter.ai/api/alpha/decisions"
	// DefaultJevModel 是默认 Jev 模型标识。
	DefaultJevModel = "jev-latest"
	// JevChunkSize 是单次评分请求的最大候选条数。
	JevChunkSize = 150
	// JevDefaultTimeout 是单次 Jev 请求默认超时。
	JevDefaultTimeout = 8 * time.Second
	// JevDefaultConcurrency 是默认并发请求槽位上限。
	JevDefaultConcurrency = 2

	// JevDropBelow 低于该置信度的候选将在预筛阶段剔除（标题含目标片名保底除外）。
	JevDropBelow = 0.3
	// JevUncertainBelow 处于 [0.3, 0.7) 的候选标记为“相关度存疑”。
	JevUncertainBelow = 0.7
	// JevNSFWSuspectAt 成人内容疑似阈值（配合较低相关度剔除）。
	JevNSFWSuspectAt = 0.6
	// JevNSFWDropAt 成人内容强制剔除阈值。
	JevNSFWDropAt = 0.95
)

// JevBand 表示候选相关度分层。
type JevBand string

const (
	JevBandDrop      JevBand = "drop"
	JevBandUncertain JevBand = "uncertain"
	JevBandKeep      JevBand = "keep"
)

// JevTarget 描述目标影视作品信息。
type JevTarget struct {
	Kind    string   `json:"type"` // "movie" | "tv"
	Title   string   `json:"title"`
	Aliases []string `json:"aliases"`
	Year    *int     `json:"year,omitempty"`
}

// JevCandidateInput 表示待评分的候选条目。
type JevCandidateInput struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// JevJudgeInput 是预筛评分输入。
type JevJudgeInput struct {
	Target     JevTarget           `json:"target"`
	Candidates []JevCandidateInput `json:"candidates"`
}

// JevJudgeResult 是预筛评分结果（出错降级时 Degraded 为 true 且保留全部候选）。
type JevJudgeResult struct {
	Scores       map[string]float64 `json:"scores"`
	NSFW         map[string]float64 `json:"nsfw,omitempty"`
	Model        string             `json:"model"`
	InputTokens  int                `json:"inputTokens,omitempty"`
	Cost         float64            `json:"cost,omitempty"`
	FailedChunks int                `json:"failedChunks,omitempty"`
	Degraded     bool               `json:"degraded,omitempty"`
	Reason       string             `json:"reason,omitempty"`
}

// JevHealthStatus 描述 Jev 健康探针返回。
type JevHealthStatus struct {
	Healthy   bool   `json:"healthy"`
	LatencyMs int64  `json:"latencyMs"`
	Model     string `json:"model"`
	Message   string `json:"message"`
}

// ClassifyJevScore 将相关度分值映射为分层标签；异常值一律宽容保留（fail-open）。
func ClassifyJevScore(score float64) JevBand {
	if math.IsNaN(score) || math.IsInf(score, 0) {
		return JevBandKeep
	}
	if score < JevDropBelow {
		return JevBandDrop
	}
	if score < JevUncertainBelow {
		return JevBandUncertain
	}
	return JevBandKeep
}

// IsNSFWDrop 判断某条候选是否需要因成人内容提前过滤；缺失或越界值一律宽容放行。
func IsNSFWDrop(nsfw *float64, identity *float64) bool {
	if nsfw == nil || math.IsNaN(*nsfw) || math.IsInf(*nsfw, 0) || *nsfw < 0 || *nsfw > 1 {
		return false
	}
	if *nsfw >= JevNSFWDropAt {
		return true
	}
	if *nsfw < JevNSFWSuspectAt {
		return false
	}
	return identity != nil && !math.IsNaN(*identity) && !math.IsInf(*identity, 0) && *identity >= 0 && *identity < JevUncertainBelow
}

// NormalizeTitleForContainment 对标题做宽松归一化（全角转半角近似、小写、剔除常见标点与空白）。
func NormalizeTitleForContainment(s string) string {
	var b strings.Builder
	for _, r := range s {
		// 全角 ASCII（0xFF01..0xFF5E）归一化到半角。
		if r >= 0xFF01 && r <= 0xFF5E {
			r -= 0xFEE0
		} else if r == 0x3000 {
			continue
		}
		r = unicode.ToLower(r)
		if unicode.IsSpace(r) || unicode.IsPunct(r) || unicode.IsSymbol(r) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// TitleContainsTarget 判断候选标题是否原样包含目标标题或任一别名（作为防误杀保底）。
func TitleContainsTarget(candidateTitle string, target JevTarget) bool {
	candNorm := NormalizeTitleForContainment(candidateTitle)
	if candNorm == "" {
		return false
	}
	names := make([]string, 0, 1+len(target.Aliases))
	names = append(names, target.Title)
	names = append(names, target.Aliases...)
	for _, raw := range names {
		n := NormalizeTitleForContainment(raw)
		if n != "" && strings.Contains(candNorm, n) {
			return true
		}
	}
	return false
}

// JevClient 调用 Jev 决策模型进行候选相关度与成人内容预筛。
type JevClient struct {
	APIKey      string
	BaseURL     string
	Model       string
	Timeout     time.Duration
	ChunkSize   int
	Concurrency int
	HTTPClient  *http.Client

	semMu sync.Mutex
	sem   chan struct{}
}

// NewJevClient 创建 Jev 客户端；若 baseURL 为空则使用默认 OpenRouter 决策地址。
func NewJevClient(apiKey, baseURL string, httpClient *http.Client) *JevClient {
	ep := strings.TrimSpace(baseURL)
	if ep == "" {
		ep = DefaultJevBaseURL
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: JevDefaultTimeout}
	}
	return &JevClient{
		APIKey:      strings.TrimSpace(apiKey),
		BaseURL:     ep,
		Model:       DefaultJevModel,
		Timeout:     JevDefaultTimeout,
		ChunkSize:   JevChunkSize,
		Concurrency: JevDefaultConcurrency,
		HTTPClient:  httpClient,
	}
}

func (c *JevClient) acquire(ctx context.Context) (func(), error) {
	limit := c.Concurrency
	if limit < 1 {
		limit = JevDefaultConcurrency
	}
	c.semMu.Lock()
	if c.sem == nil {
		c.sem = make(chan struct{}, limit)
	}
	ch := c.sem
	c.semMu.Unlock()

	select {
	case ch <- struct{}{}:
		return func() { <-ch }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// JudgeCandidates 并发分片评分；若未配置密钥、超时或上游故障，自动优雅降级返回 Degraded=true 而不阻断主流程。
func (c *JevClient) JudgeCandidates(ctx context.Context, input JevJudgeInput) JevJudgeResult {
	res, err := c.JudgeCandidatesStrict(ctx, input)
	if err != nil {
		return JevJudgeResult{
			Scores:   map[string]float64{},
			NSFW:     map[string]float64{},
			Model:    c.effectiveModel(),
			Degraded: true,
			Reason:   scrubProviderSecrets(err.Error(), c.APIKey),
		}
	}
	return res
}

// JudgeCandidatesStrict 与 JudgeCandidates 类似，但在全部分片失败时返回脱敏后的错误。
func (c *JevClient) JudgeCandidatesStrict(ctx context.Context, input JevJudgeInput) (JevJudgeResult, error) {
	model := c.effectiveModel()
	if len(input.Candidates) == 0 {
		return JevJudgeResult{Scores: map[string]float64{}, NSFW: map[string]float64{}, Model: model}, nil
	}
	if strings.TrimSpace(c.APIKey) == "" {
		return JevJudgeResult{}, errors.New("未配置 Jev API Key")
	}

	chunkSize := c.ChunkSize
	if chunkSize <= 0 {
		chunkSize = JevChunkSize
	}

	var chunks []JevJudgeInput
	for i := 0; i < len(input.Candidates); i += chunkSize {
		end := i + chunkSize
		if end > len(input.Candidates) {
			end = len(input.Candidates)
		}
		chunks = append(chunks, JevJudgeInput{
			Target:     input.Target,
			Candidates: input.Candidates[i:end],
		})
	}

	type chunkOutcome struct {
		res JevJudgeResult
		err error
	}
	outcomes := make([]chunkOutcome, len(chunks))
	var wg sync.WaitGroup
	for i, ch := range chunks {
		wg.Add(1)
		go func(idx int, chunk JevJudgeInput) {
			defer wg.Done()
			r, err := c.judgeChunk(ctx, chunk)
			outcomes[idx] = chunkOutcome{res: r, err: err}
		}(i, ch)
	}
	wg.Wait()

	merged := JevJudgeResult{
		Scores: map[string]float64{},
		NSFW:   map[string]float64{},
		Model:  model,
	}
	var firstErr error
	succeeded := 0
	for _, out := range outcomes {
		if out.err != nil {
			merged.FailedChunks++
			if firstErr == nil {
				firstErr = out.err
			}
			continue
		}
		if succeeded == 0 && out.res.Model != "" {
			merged.Model = out.res.Model
		}
		succeeded++
		for k, v := range out.res.Scores {
			merged.Scores[k] = v
		}
		for k, v := range out.res.NSFW {
			merged.NSFW[k] = v
		}
		merged.InputTokens += out.res.InputTokens
		merged.Cost += out.res.Cost
	}

	if succeeded == 0 {
		if firstErr == nil {
			firstErr = errors.New("Jev 评分请求全部失败")
		}
		return JevJudgeResult{}, firstErr
	}
	if merged.FailedChunks > 0 {
		merged.Degraded = true
		if firstErr != nil {
			merged.Reason = fmt.Sprintf("部分分片失败（%d/%d）: %s", merged.FailedChunks, len(chunks), scrubProviderSecrets(firstErr.Error(), c.APIKey))
		}
	}
	return merged, nil
}

// ProbeHealth 执行轻量健康探针，检测密钥与决策端点连通性（错误信息绝对脱敏）。
func (c *JevClient) ProbeHealth(ctx context.Context) JevHealthStatus {
	start := time.Now()
	model := c.effectiveModel()
	if strings.TrimSpace(c.APIKey) == "" {
		return JevHealthStatus{
			Healthy:   false,
			LatencyMs: time.Since(start).Milliseconds(),
			Model:     model,
			Message:   "未配置 Jev API Key，预筛将自动跳过",
		}
	}
	probeInput := JevJudgeInput{
		Target: JevTarget{Kind: "movie", Title: "沙丘", Aliases: []string{"Dune"}},
		Candidates: []JevCandidateInput{
			{ID: "probe_1", Title: "Dune.2021.1080p"},
		},
	}
	res, err := c.judgeChunk(ctx, probeInput)
	latency := time.Since(start).Milliseconds()
	if err != nil {
		return JevHealthStatus{
			Healthy:   false,
			LatencyMs: latency,
			Model:     model,
			Message:   "Jev 健康检查失败: " + scrubProviderSecrets(err.Error(), c.APIKey),
		}
	}
	if res.Model != "" {
		model = res.Model
	}
	return JevHealthStatus{
		Healthy:   true,
		LatencyMs: latency,
		Model:     model,
		Message:   "Jev 决策服务连通正常",
	}
}

type jevAPIResponse struct {
	Model   string `json:"model"`
	Answers map[string]struct {
		Noul *float64 `json:"noul"`
	} `json:"answers"`
	Usage *struct {
		InputTokens *float64 `json:"input_tokens"`
		Cost        *float64 `json:"cost"`
	} `json:"usage"`
}

func (c *JevClient) judgeChunk(ctx context.Context, chunk JevJudgeInput) (JevJudgeResult, error) {
	release, err := c.acquire(ctx)
	if err != nil {
		return JevJudgeResult{}, fmt.Errorf("等待 Jev 并发槽位中断: %w", err)
	}
	defer release()

	timeout := c.Timeout
	if timeout <= 0 {
		timeout = JevDefaultTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	candMap := make(map[string]string, len(chunk.Candidates))
	questions := make(map[string]map[string]string, len(chunk.Candidates)*2)
	for i, cand := range chunk.Candidates {
		k := fmt.Sprintf("c%d", i)
		candMap[k] = cand.Title
		questions[k] = map[string]string{
			"type":         "noul",
			"instructions": buildJevQuestionText(chunk.Target.Kind, k),
		}
		nk := fmt.Sprintf("n%d", i)
		questions[nk] = map[string]string{
			"type":         "noul",
			"instructions": buildJevNSFWText(k),
		}
	}

	aliases := chunk.Target.Aliases
	if aliases == nil {
		aliases = []string{}
	}
	var yearVal any
	if chunk.Target.Year != nil {
		yearVal = *chunk.Target.Year
	}

	bodyMap := map[string]any{
		"model": c.effectiveModel(),
		"state": map[string]any{
			"target": map[string]any{
				"title":   chunk.Target.Title,
				"type":    chunk.Target.Kind,
				"year":    yearVal,
				"aliases": aliases,
			},
			"candidates": candMap,
		},
		"questions": questions,
	}
	payload, err := json.Marshal(bodyMap)
	if err != nil {
		return JevJudgeResult{}, fmt.Errorf("序列化 Jev 请求失败: %w", err)
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.BaseURL, bytes.NewReader(payload))
	if err != nil {
		return JevJudgeResult{}, fmt.Errorf("构造 Jev 请求失败: %s", scrubProviderSecrets(err.Error(), c.APIKey))
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(c.APIKey))
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return JevJudgeResult{}, fmt.Errorf("请求 Jev 失败: %s", scrubProviderSecrets(err.Error(), c.APIKey))
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return JevJudgeResult{}, fmt.Errorf("Jev 返回 HTTP %d", resp.StatusCode)
	}

	rawBody, err := readLimitedBody(resp.Body, maxProviderResponseBytes)
	if err != nil {
		return JevJudgeResult{}, fmt.Errorf("读取 Jev 响应失败: %w", err)
	}

	var parsed jevAPIResponse
	if err := json.Unmarshal(rawBody, &parsed); err != nil {
		return JevJudgeResult{}, errors.New("Jev 返回了非法 JSON")
	}
	if parsed.Answers == nil {
		return JevJudgeResult{}, errors.New("Jev 响应缺少 answers 字段")
	}

	scores := make(map[string]float64, len(chunk.Candidates))
	nsfw := make(map[string]float64, len(chunk.Candidates))
	for i, cand := range chunk.Candidates {
		k := fmt.Sprintf("c%d", i)
		ans, exists := parsed.Answers[k]
		if !exists || ans.Noul == nil || math.IsNaN(*ans.Noul) || math.IsInf(*ans.Noul, 0) || *ans.Noul < 0 || *ans.Noul > 1 {
			return JevJudgeResult{}, fmt.Errorf("Jev 响应字段 %s 不是 0..1 有效数值", k)
		}
		scores[cand.ID] = *ans.Noul

		if na, ok := parsed.Answers[fmt.Sprintf("n%d", i)]; ok && na.Noul != nil {
			v := *na.Noul
			if !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 && v <= 1 {
				nsfw[cand.ID] = v
			}
		}
	}

	out := JevJudgeResult{
		Scores: scores,
		NSFW:   nsfw,
		Model:  parsed.Model,
	}
	if out.Model == "" {
		out.Model = c.effectiveModel()
	}
	if parsed.Usage != nil {
		if parsed.Usage.InputTokens != nil {
			out.InputTokens = int(*parsed.Usage.InputTokens)
		}
		if parsed.Usage.Cost != nil {
			out.Cost = *parsed.Usage.Cost
		}
	}
	return out, nil
}

func (c *JevClient) effectiveModel() string {
	if m := strings.TrimSpace(c.Model); m != "" {
		return m
	}
	return DefaultJevModel
}

func buildJevQuestionText(kind, key string) string {
	if kind == "movie" {
		return fmt.Sprintf("`candidates.%s` 明确是 `target.title`(`target.year`)这部电影本身,而不是续集/前传/翻拍/同IP不同片/同名综艺或动画。`target.aliases` 是原名/别名,候选用这些名字也算指向目标。", key)
	}
	return fmt.Sprintf("`candidates.%s` 明确指向 `target.title` 这部剧集/动漫作品(不是仅关键词相似的其它作品;第1季可无季标记,第2季以上必须明确标出季)。同一IP的剧场版/电影/广播剧/有声书/漫画/游戏/衍生动画/综艺都不算这部剧集本身,必须判否。`target.year` 是首播年份:候选标注年份比首播年份早2年及以上,必定是同名/近名的另一部作品,应判否;标注年份晚于首播年份的可能是同一部剧的后续季,不能仅凭年份判否。`target.aliases` 是原名/别名,候选用这些名字也算指向目标。", key)
}

func buildJevNSFWText(key string) string {
	return fmt.Sprintf("`candidates.%s` 是色情或成人向资源:标题露骨描述性行为/身体,或明确标注 R18、成人版、H、AV、同人H本、裸聊直播等。正常电影/剧集/动漫/纪录片(包括情色题材的正规院线片、限制级剧情片)判否。", key)
}

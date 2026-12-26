package engine

import (
	"strings"
	"time"
)

// ListAccounts 返回当前内存中的全部账号快照。
func (m *MemStore) ListAccounts() []*Account {
	m.acctMu.RLock()
	defer m.acctMu.RUnlock()
	out := make([]*Account, 0, len(m.accounts))
	for _, a := range m.accounts {
		out = append(out, cloneAccount(a))
	}
	return out
}

// FindAccountByUsername 按用户名查找账号（区分大小写，与老库 PostgreSQL UNIQUE 语义一致）。
func (m *MemStore) FindAccountByUsername(username string) (*Account, bool) {
	u := strings.TrimSpace(username)
	m.acctMu.RLock()
	defer m.acctMu.RUnlock()
	for _, a := range m.accounts {
		if a.Username == u {
			return cloneAccount(a), true
		}
	}
	return nil, false
}

// MarkAllEventsRead 将指定账号/分类下未读事件批量标为已读，同步加入脏落盘队列并返回更新条数。
func (m *MemStore) MarkAllEventsRead(accountID, category string) int {
	m.eventMu.Lock()
	var dirtyEvents []*Event
	for _, e := range m.eventsByAcct[accountID] {
		if (category == "" || e.Category == category) && !e.Read {
			e.Read = true
			dirtyEvents = append(dirtyEvents, cloneEvent(e))
		}
	}
	m.eventMu.Unlock()

	if len(dirtyEvents) == 0 {
		return 0
	}
	if m.opts.FlushFunc != nil {
		m.dirtyMu.Lock()
		m.dirty.Events = append(m.dirty.Events, dirtyEvents...)
		m.dirtyMu.Unlock()
	}
	m.notifyChange("event_read", accountID)
	return len(dirtyEvents)
}

// PutKV 快捷写入或覆盖一条 KV 记录（锁内原子设置，永不静默丢写）。
func (m *MemStore) PutKV(entry *KVEntry) {
	if entry == nil {
		return
	}
	m.kvSetInternal(entry.Namespace, entry.AccountID, entry.Key, entry.Val, entry.ExpiresAt, entry.Version, entry.UpdatedAt, true)
}

// Stats 返回内存引擎当前热数据体量统计。
func (m *MemStore) Stats() map[string]any {
	m.acctMu.RLock()
	accCnt := len(m.accounts)
	drvCnt := len(m.drives)
	m.acctMu.RUnlock()

	m.partMu.RLock()
	workCnt := len(m.workToKey)
	m.partMu.RUnlock()

	m.fileMu.RLock()
	fileCnt := len(m.files)
	m.fileMu.RUnlock()

	m.jobMu.RLock()
	jobCnt := len(m.jobs)
	activeJobCnt := 0
	for _, set := range m.activeByAcct {
		activeJobCnt += len(set)
	}
	m.jobMu.RUnlock()

	m.eventMu.RLock()
	evtCnt := len(m.eventsByID)
	m.eventMu.RUnlock()

	return map[string]any{
		"accounts":   accCnt,
		"drives":     drvCnt,
		"works":      workCnt,
		"files":      fileCnt,
		"jobs":       jobCnt,
		"activeJobs": activeJobCnt,
		"events":     evtCnt,
		"updatedAt":  time.Now().UTC().Format(time.RFC3339),
	}
}

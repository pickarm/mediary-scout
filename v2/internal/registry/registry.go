package registry

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"sync"
)

// ConfigFieldSchema 描述任意插件/动作/设置项的动态元数据，前端据此零硬编码自动生成表单。
type ConfigFieldSchema struct {
	Key         string   `json:"key"`
	Label       string   `json:"label"`
	Type        string   `json:"type"` // string | secret | bool | number | select | url | json | list
	Default     any      `json:"default,omitempty"`
	Required    bool     `json:"required,omitempty"`
	Options     []string `json:"options,omitempty"`
	Group       string   `json:"group"`
	Description string   `json:"description,omitempty"`
	Secret      bool     `json:"secret,omitempty"`
}

// DriveBrandMeta 网盘品牌静态能力声明（完全自注册，前端与调度器零硬分支）。
type DriveBrandMeta struct {
	Provider                   string              `json:"provider"`
	Label                      string              `json:"label"`
	AuthKind                   string              `json:"authKind"` // cookie | token
	ProvisionRootID            string              `json:"provisionRootId"`
	WriteScope                 string              `json:"writeScope"` // parents | listed
	SupportsMagnet             bool                `json:"supportsMagnet"`
	SupportsQRConfirm          bool                `json:"supportsQrConfirm"`
	AssumeChineseSubsFromTitle bool                `json:"assumeChineseSubsFromTitle"`
	ResourceProviderKinds      []string            `json:"resourceProviderKinds"`
	RequiredCredentialKeys     []string            `json:"requiredCredentialKeys,omitempty"`
	ConfigSchema               []ConfigFieldSchema `json:"configSchema,omitempty"`
}

// PluginMeta 资源源/社区源/刮削器/签到渠道/推送渠道/机器人等统一插件元信息。
type PluginMeta struct {
	ID           string              `json:"id"`
	Kind         string              `json:"kind"` // source | community | scraper | checkin | notify | bot | media_server | solver
	Label        string              `json:"label"`
	Description  string              `json:"description,omitempty"`
	DefaultOn    bool                `json:"defaultOn"`
	RedactedKeys []string            `json:"redactedKeys,omitempty"`
	RehearsalOK  bool                `json:"rehearsalOk"`
	ConfigSchema []ConfigFieldSchema `json:"configSchema,omitempty"`
}

// JobMeta 后台调度任务元信息（替代写死的 11 个定时器）。
type JobMeta struct {
	Kind           string `json:"kind"`
	Label          string `json:"label"`
	Trigger        string `json:"trigger"` // event | interval | daily | manual
	DefaultSeconds int    `json:"defaultSeconds,omitempty"`
	MaxConcurrency int    `json:"maxConcurrency"`
	RehearsalOK    bool   `json:"rehearsalOk"`
}

// ActionContext 动作执行上下文，统一携带账号/工作区/权限与模式信息。
type ActionContext struct {
	AccountID    string
	Username     string
	IsOwner      bool
	DriveID      string
	Rehearsal    bool
	DemoMode     bool
	Channel      string // http | agent_api | ai_tool | ai_setup_tool | bot_cmd
	RemoteIP     string
	RawRequestID string
}

// ActionHandler 统一动作处理器签名。
type ActionHandler func(ctx context.Context, ac ActionContext, input map[string]any) (any, error)

// ActionSpec 统一动作定义：一次注册，同时生成 HTTP 路由、外部 Agent 接口、AI 工具与机器人指令。
type ActionSpec struct {
	Name        string              `json:"name"`
	Title       string              `json:"title"`
	Description string              `json:"description"`
	Method      string              `json:"method"`
	Paths       []string            `json:"paths"`
	AuthLevel   string              `json:"authLevel"` // public | user | owner | agent_token
	RehearsalOK bool                `json:"rehearsalOk"`
	ExposeAs    []string            `json:"exposeAs"` // http | agent_api | ai_tool | ai_setup_tool | ai_power_tool | bot_cmd
	Params      []ConfigFieldSchema `json:"params,omitempty"`
	Handler     ActionHandler       `json:"-"`
}

// NavItem 元数据驱动的导航菜单项。
type NavItem struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Path  string `json:"path"`
	Icon  string `json:"icon"`
	Group string `json:"group"`
	Order int    `json:"order"`
}

// Snapshot 下发给前端 /api/meta/registry 的完整活架构自描述快照。
type Snapshot struct {
	Drives  []DriveBrandMeta `json:"drives"`
	Plugins []PluginMeta     `json:"plugins"`
	Jobs    []JobMeta        `json:"jobs"`
	Actions []ActionSpec     `json:"actions"`
	Nav     []NavItem        `json:"nav"`
}

// Hub 巡影 v2 全局活架构注册中心。
type Hub struct {
	mu      sync.RWMutex
	drives  map[string]DriveBrandMeta
	plugins map[string]PluginMeta
	jobs    map[string]JobMeta
	actions map[string]ActionSpec
	nav     map[string]NavItem
	cached  []byte
}

// NewHub 创建空的活架构注册中心。
func NewHub() *Hub {
	return &Hub{
		drives:  make(map[string]DriveBrandMeta),
		plugins: make(map[string]PluginMeta),
		jobs:    make(map[string]JobMeta),
		actions: make(map[string]ActionSpec),
		nav:     make(map[string]NavItem),
	}
}

func (h *Hub) RegisterDrive(meta DriveBrandMeta) error {
	if meta.Provider == "" {
		return fmt.Errorf("网盘 provider 不能为空")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.drives[meta.Provider] = meta
	h.cached = nil
	return nil
}

func (h *Hub) RegisterPlugin(meta PluginMeta) error {
	if meta.ID == "" {
		return fmt.Errorf("插件 id 不能为空")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.plugins[meta.ID] = meta
	h.cached = nil
	return nil
}

func (h *Hub) RegisterJob(meta JobMeta) error {
	if meta.Kind == "" {
		return fmt.Errorf("任务 kind 不能为空")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.jobs[meta.Kind] = meta
	h.cached = nil
	return nil
}

func (h *Hub) RegisterAction(spec ActionSpec) error {
	if spec.Name == "" || spec.Handler == nil {
		return fmt.Errorf("动作名称与处理器均不能为空")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.actions[spec.Name] = spec
	h.cached = nil
	return nil
}

func (h *Hub) RegisterNav(item NavItem) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.nav[item.ID] = item
	h.cached = nil
}

func (h *Hub) GetAction(name string) (ActionSpec, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	a, ok := h.actions[name]
	return a, ok
}

func (h *Hub) GetDrive(provider string) (DriveBrandMeta, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	d, ok := h.drives[provider]
	return d, ok
}

func (h *Hub) ActionsByExpose(channel string) []ActionSpec {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var out []ActionSpec
	for _, a := range h.actions {
		for _, e := range a.ExposeAs {
			if e == channel {
				out = append(out, a)
				break
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (h *Hub) Snapshot() Snapshot {
	h.mu.RLock()
	defer h.mu.RUnlock()
	snap := Snapshot{
		Drives:  make([]DriveBrandMeta, 0, len(h.drives)),
		Plugins: make([]PluginMeta, 0, len(h.plugins)),
		Jobs:    make([]JobMeta, 0, len(h.jobs)),
		Actions: make([]ActionSpec, 0, len(h.actions)),
		Nav:     make([]NavItem, 0, len(h.nav)),
	}
	for _, d := range h.drives {
		snap.Drives = append(snap.Drives, d)
	}
	for _, p := range h.plugins {
		snap.Plugins = append(snap.Plugins, p)
	}
	for _, j := range h.jobs {
		snap.Jobs = append(snap.Jobs, j)
	}
	for _, a := range h.actions {
		snap.Actions = append(snap.Actions, a)
	}
	for _, n := range h.nav {
		snap.Nav = append(snap.Nav, n)
	}
	sort.Slice(snap.Drives, func(i, j int) bool { return snap.Drives[i].Provider < snap.Drives[j].Provider })
	sort.Slice(snap.Plugins, func(i, j int) bool { return snap.Plugins[i].ID < snap.Plugins[j].ID })
	sort.Slice(snap.Jobs, func(i, j int) bool { return snap.Jobs[i].Kind < snap.Jobs[j].Kind })
	sort.Slice(snap.Actions, func(i, j int) bool { return snap.Actions[i].Name < snap.Actions[j].Name })
	sort.Slice(snap.Nav, func(i, j int) bool { return snap.Nav[i].Order < snap.Nav[j].Order })
	return snap
}

// SnapshotJSON 返回预缓存的注册表 JSON 字节块（写入时失效，读请求零序列化）。
func (h *Hub) SnapshotJSON() ([]byte, error) {
	h.mu.RLock()
	if len(h.cached) > 0 {
		b := h.cached
		h.mu.RUnlock()
		return b, nil
	}
	h.mu.RUnlock()

	snap := h.Snapshot()
	raw, err := json.Marshal(snap)
	if err != nil {
		return nil, err
	}
	h.mu.Lock()
	h.cached = raw
	h.mu.Unlock()
	return raw, nil
}

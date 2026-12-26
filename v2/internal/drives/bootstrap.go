package drives

import (
	"net/http"

	"github.com/pickarm/mediary-scout/v2/internal/registry"
)

// RegisterAllDrives 将全部六大网盘活插件统一注册进活架构注册中心（新增第 7 块盘只需在此增加一行）。
func RegisterAllDrives(hub *registry.Hub, httpClient *http.Client) *Manager {
	mgr := NewManager(httpClient)
	mgr.Register(hub, NewPan115Driver(httpClient))
	mgr.Register(hub, NewQuarkDriver(httpClient))
	mgr.Register(hub, NewUCDriver(httpClient))
	mgr.Register(hub, NewGuangYaDriver(httpClient))
	mgr.Register(hub, NewTianyiDriver(httpClient))
	mgr.Register(hub, NewPan123Driver(httpClient))
	return mgr
}

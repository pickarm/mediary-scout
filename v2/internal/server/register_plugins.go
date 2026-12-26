package server

import (
	"github.com/pickarm/mediary-scout/v2/internal/registry"
)

// RegisterAllPlugins 将巡影 v2 全部 15+ 外部源/社区源/刮削/签到/审计/机器人插件自注册进活架构注册中心。
// 新增任何新源或新能力只需在此补充一项声明，前端 /settings 自动生成配置表单与保存通道。
func RegisterAllPlugins(hub *registry.Hub) {
	plugins := []registry.PluginMeta{
		{
			ID: "tmdb", Kind: "source", Label: "TMDB 元数据", DefaultOn: true, RehearsalOK: true,
			Description: "并发分页 40 条检索、5 分钟线路熔断与内置图片代理。",
			RedactedKeys: []string{"tmdb_api_key"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "tmdb_api_key", Label: "TMDB Token / API Key", Type: "secret", Group: "基础源", Secret: true, Description: "留空则自动使用内置代理"},
			},
		},
		{
			ID: "pansou", Kind: "source", Label: "PanSou 盘搜", DefaultOn: true, RehearsalOK: false,
			Description: "主网盘聚合搜索源。",
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "pansou_base_url", Label: "PanSou 服务地址", Type: "url", Group: "基础源", Default: "https://so.252035.xyz"},
			},
		},
		{
			ID: "prowlarr", Kind: "source", Label: "Prowlarr 磁力/PT", DefaultOn: false, RehearsalOK: false,
			RedactedKeys: []string{"prowlarr_api_key"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "prowlarr_base_url", Label: "服务地址", Type: "url", Group: "基础源"},
				{Key: "prowlarr_api_key", Label: "API Key", Type: "secret", Group: "基础源", Secret: true},
			},
		},
		{
			ID: "haisou", Kind: "source", Label: "HaiSou 海搜", DefaultOn: false, RehearsalOK: false,
			RedactedKeys: []string{"haisou_api_key"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "haisou_api_key", Label: "API Key", Type: "secret", Group: "基础源", Secret: true},
			},
		},
		{
			ID: "jev", Kind: "source", Label: "Jev 智能预筛", DefaultOn: false, RehearsalOK: false,
			RedactedKeys: []string{"jev_api_key"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "jev_prefilter_enabled", Label: "启用预筛", Type: "bool", Group: "基础源", Default: false},
				{Key: "jev_base_url", Label: "服务地址", Type: "url", Group: "基础源"},
				{Key: "jev_model", Label: "模型标识", Type: "string", Group: "基础源"},
				{Key: "jev_api_key", Label: "API Key", Type: "secret", Group: "基础源", Secret: true},
			},
		},
		{
			ID: "assrt", Kind: "source", Label: "Assrt 伪射手字幕", DefaultOn: false, RehearsalOK: false,
			RedactedKeys: []string{"assrt_token"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "assrt_token", Label: "API Token", Type: "secret", Group: "基础源", Secret: true},
			},
		},
		{
			ID: "nullbr", Kind: "community", Label: "Nullbr 资源源", DefaultOn: false, RehearsalOK: false,
			RedactedKeys: []string{"nullbr_api_key"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "nullbr_base_url", Label: "服务地址", Type: "url", Group: "社区源"},
				{Key: "nullbr_app_id", Label: "App ID", Type: "string", Group: "社区源"},
				{Key: "nullbr_api_key", Label: "API Key", Type: "secret", Group: "社区源", Secret: true},
			},
		},
		{
			ID: "xiaoya", Kind: "community", Label: "小雅离线索引（纯 PG）", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "xiaoya_enabled", Label: "启用小雅索引", Type: "bool", Group: "社区源", Default: false},
				{Key: "xiaoya_base_url", Label: "索引基址", Type: "url", Group: "社区源"},
				{Key: "xiaoya_sync_interval_hours", Label: "同步周期（小时）", Type: "number", Group: "社区源", Default: 24},
			},
		},
		{
			ID: "online_docs", Kind: "community", Label: "在线文档源（腾讯/金山）", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "online_docs_sources", Label: "文档列表（JSON）", Type: "json", Group: "社区源"},
			},
		},
		{
			ID: "anime_sources", Kind: "community", Label: "动漫专源（AnimeGarden + Mikan）", DefaultOn: true, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "anime_sources_enabled", Label: "启用动漫专源", Type: "bool", Group: "社区源", Default: true},
				{Key: "anime_garden_base_url", Label: "AnimeGarden 地址", Type: "url", Group: "社区源"},
				{Key: "mikan_base_url", Label: "Mikan 地址", Type: "url", Group: "社区源"},
			},
		},
		{
			ID: "hdhive", Kind: "community", Label: "HDHive 影巢", DefaultOn: false, RehearsalOK: false,
			RedactedKeys: []string{"hdhive_api_key", "hdhive_client_secret", "hdhive_oauth_broker_secret"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "hdhive_enabled", Label: "启用影巢", Type: "bool", Group: "社区源", Default: false},
				{Key: "hdhive_auth_mode", Label: "鉴权模式", Type: "select", Group: "社区源", Options: []string{"own_openapi", "oauth_broker", "manual_token"}},
				{Key: "hdhive_base_url", Label: "服务地址", Type: "url", Group: "社区源"},
				{Key: "hdhive_api_key", Label: "API Key / Token", Type: "secret", Group: "社区源", Secret: true},
			},
		},
		{
			ID: "juying", Kind: "community", Label: "聚影 WebAPI", DefaultOn: false, RehearsalOK: false,
			RedactedKeys: []string{"juying_password"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "juying_enabled", Label: "启用聚影", Type: "bool", Group: "社区源", Default: false},
				{Key: "juying_base_url", Label: "服务地址", Type: "url", Group: "社区源"},
				{Key: "juying_username", Label: "用户名", Type: "string", Group: "社区源"},
				{Key: "juying_password", Label: "密码", Type: "secret", Group: "社区源", Secret: true},
			},
		},
		{
			ID: "cloud_solver", Kind: "solver", Label: "云端过盾/人机验证网关（波次 6）", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "cloud_solver_config_json", Label: "过盾配置（JSON）", Type: "json", Group: "社区源"},
			},
		},
		{
			ID: "dian115", Kind: "community", Label: "点点115（P-256 签名）", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{{Key: "dian115_config_json", Label: "配置（JSON）", Type: "json", Group: "扩展社区源"}},
		},
		{
			ID: "hdhaven", Kind: "community", Label: "HDHaven", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{{Key: "hdhaven_config_json", Label: "配置（JSON）", Type: "json", Group: "扩展社区源"}},
		},
		{
			ID: "pianku", Kind: "community", Label: "片库", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{{Key: "pianku_config_json", Label: "配置（JSON）", Type: "json", Group: "扩展社区源"}},
		},
		{
			ID: "seedhub", Kind: "community", Label: "SeedHub", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{{Key: "seedhub_config_json", Label: "配置（JSON）", Type: "json", Group: "扩展社区源"}},
		},
		{
			ID: "woniu", Kind: "community", Label: "蜗牛", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{{Key: "woniu_config_json", Label: "配置（JSON）", Type: "json", Group: "扩展社区源"}},
		},
		{
			ID: "checkin", Kind: "checkin", Label: "自动签到中心（115 严守零外呼）", DefaultOn: true, RehearsalOK: true,
			Description: "支持 HDHive/聚影/夸克自动签到与 14 天打卡日历；115 仅提供本地手动确认与官方链接。",
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "checkin_config_json", Label: "签到配置（JSON）", Type: "json", Group: "增强能力"},
			},
		},
		{
			ID: "douban", Kind: "scraper", Label: "豆瓣想看与多源刮削", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "douban_wish_config", Label: "豆瓣想看配置（JSON）", Type: "json", Group: "增强能力"},
			},
		},
		{
			ID: "media_server", Kind: "media_server", Label: "Emby / Jellyfin / Plex 媒体服务器", DefaultOn: true, RehearsalOK: false,
			Description: "配置媒体服务器地址与密钥，支持入库秒级局部刷新与真实库存审计。",
			RedactedKeys: []string{"media_server_emby_api_key", "media_server_jellyfin_api_key", "media_server_plex_token"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "media_server_emby_url", Label: "Emby 服务地址", Type: "url", Group: "媒体服务器"},
				{Key: "media_server_emby_api_key", Label: "Emby API Key", Type: "secret", Group: "媒体服务器", Secret: true},
				{Key: "media_server_jellyfin_url", Label: "Jellyfin 服务地址", Type: "url", Group: "媒体服务器"},
				{Key: "media_server_jellyfin_api_key", Label: "Jellyfin API Key", Type: "secret", Group: "媒体服务器", Secret: true},
				{Key: "media_server_plex_url", Label: "Plex 服务地址", Type: "url", Group: "媒体服务器"},
				{Key: "media_server_plex_token", Label: "Plex Token", Type: "secret", Group: "媒体服务器", Secret: true},
				{Key: "media_server_refresh_delay_sec", Label: "刷新防抖延迟（秒）", Type: "number", Group: "媒体服务器", Default: 3},
			},
		},
		{
			ID: "media_server_audit", Kind: "media_server", Label: "Emby / Jellyfin 真实库存审计", DefaultOn: false, RehearsalOK: false,
			Description: "物理拦截 /Shows/Missing，保护 PT 官组与 ASS/SSA/特效字幕旧文件。",
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "media_server_audit_config", Label: "审计配置（JSON）", Type: "json", Group: "增强能力"},
			},
		},
		{
			ID: "llm", Kind: "bot", Label: "内置 AI 助手与配置管家", DefaultOn: true, RehearsalOK: true,
			RedactedKeys: []string{"llm_api_key"},
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "llm_base_url", Label: "Base URL", Type: "url", Group: "AI 与机器人"},
				{Key: "llm_model_id", Label: "模型 ID", Type: "string", Group: "AI 与机器人"},
				{Key: "llm_api_key", Label: "API Key", Type: "secret", Group: "AI 与机器人", Secret: true},
			},
		},
		{
			ID: "messaging_bots", Kind: "bot", Label: "三平台消息机器人（微信/飞书/TG）", DefaultOn: false, RehearsalOK: false,
			ConfigSchema: []registry.ConfigFieldSchema{
				{Key: "messaging_connections", Label: "机器人连接配置（JSON）", Type: "json", Group: "AI 与机器人"},
			},
		},
	}
	for _, p := range plugins {
		_ = hub.RegisterPlugin(p)
	}
}

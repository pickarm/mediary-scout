package providers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseAndSplitShareURL(t *testing.T) {
	cases := []struct {
		name     string
		raw      string
		explicit string
		wantType string
		wantCode string
		wantPwd  string
		wantOK   bool
	}{
		{
			name:     "115分享链",
			raw:      "https://115cdn.com/s/sw3abc123?password=8899",
			wantType: ResourceType115,
			wantCode: "sw3abc123",
			wantPwd:  "8899",
			wantOK:   true,
		},
		{
			name:     "夸克分享链",
			raw:      "https://pan.quark.cn/s/98ab76cd?passcode=q1w2",
			wantType: ResourceTypeQuark,
			wantCode: "98ab76cd",
			wantPwd:  "q1w2",
			wantOK:   true,
		},
		{
			name:     "UC分享链",
			raw:      "https://drive.uc.cn/s/uc12345?pwd=abcd",
			wantType: ResourceTypeUC,
			wantCode: "uc12345",
			wantPwd:  "abcd",
			wantOK:   true,
		},
		{
			name:     "光鸭分享链",
			raw:      "https://www.guangyapan.com/s/gy_01-23?code=7788",
			wantType: ResourceTypeGuangYa,
			wantCode: "gy_01-23",
			wantPwd:  "7788",
			wantOK:   true,
		},
		{
			name:     "天翼短链",
			raw:      "https://cloud.189.cn/t/tyABC123?accessCode=1234",
			wantType: ResourceTypeTianyi,
			wantCode: "tyABC123",
			wantPwd:  "1234",
			wantOK:   true,
		},
		{
			name:     "天翼web分享链",
			raw:      "https://cloud.189.cn/web/share?code=tyWeb99&pwd=xy99",
			wantType: ResourceTypeTianyi,
			wantCode: "tyWeb99",
			wantPwd:  "xy99",
			wantOK:   true,
		},
		{
			name:     "123镜像域名分享链",
			raw:      "https://www.123865.com/s/pan-key?pwd=6666",
			wantType: ResourceType123,
			wantCode: "pan-key",
			wantPwd:  "6666",
			wantOK:   true,
		},
		{
			name:     "磁力链接提取Hash",
			raw:      "magnet:?xt=urn:btih:ABCDEF1234567890&dn=test",
			wantType: ResourceTypeMagnet,
			wantCode: "abcdef1234567890",
			wantOK:   true,
		},
		{
			name:   "拦截仿冒夸克域名",
			raw:    "https://evilpan.quark.cn/s/fake123",
			wantOK: false,
		},
		{
			name:   "拦截光鸭子路径注入",
			raw:    "https://guangyapan.com/s/abc/other",
			wantOK: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotType, gotCode, gotPwd, ok := ParseShareURL(tc.raw)
			if ok != tc.wantOK {
				t.Fatalf("ParseShareURL(%q) ok=%v, 期望 %v", tc.raw, ok, tc.wantOK)
			}
			if !tc.wantOK {
				return
			}
			if gotType != tc.wantType || gotCode != tc.wantCode || gotPwd != tc.wantPwd {
				t.Fatalf("结果不符: type=%q code=%q pwd=%q, 期望 %q %q %q", gotType, gotCode, gotPwd, tc.wantType, tc.wantCode, tc.wantPwd)
			}
		})
	}

	clean, pwd := SplitShareURLAndPassword("https://pan.quark.cn/s/abc123?pwd=9876", "")
	if clean != "https://pan.quark.cn/s/abc123" || pwd != "9876" {
		t.Fatalf("分离参数失败: clean=%q pwd=%q", clean, pwd)
	}
	clean2, pwd2 := SplitShareURLAndPassword("https://pan.quark.cn/s/abc123 提取码：xy12", "")
	if clean2 != "https://pan.quark.cn/s/abc123" || pwd2 != "xy12" {
		t.Fatalf("分离尾缀提取码失败: clean=%q pwd=%q", clean2, pwd2)
	}
}

func TestPanSouSearchAndZeroHit(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/search" || r.Method != http.MethodPost {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		var req map[string]string
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if req["kw"] == "零命中" {
			_, _ = w.Write([]byte(`{"code":0,"message":"success","data":{"total":0}}`))
			return
		}
		n := hits.Add(1)
		if n == 1 {
			_, _ = w.Write([]byte(`{"code":0,"data":{"results":[{"title":"沙丘 4K","channel":"ch1","links":[{"type":"115","url":"https://115.com/s/sw1?password=1111","password":""},{"type":"quark","url":"https://pan.quark.cn/s/qk1?pwd=2222","password":""},{"type":"115","url":"https://evil115.com/s/fake","password":""}]}]}}`))
			return
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"results":[{"title":"沙丘 4K","channel":"ch1","links":[{"type":"115","url":"https://115.com/s/sw1?password=1111","password":""},{"type":"115","url":"magnet:?xt=urn:btih:1234567890abcdef","password":""}]}]}}`))
	}))
	defer srv.Close()

	p := NewPanSouProvider(srv.URL, func(pp *PanSouProvider) {
		pp.MaxAttempts = 3
		pp.PollInterval = time.Millisecond
	})

	cands, err := p.Search(context.Background(), "沙丘", []string{ResourceType115, ResourceTypeMagnet})
	if err != nil {
		t.Fatalf("PanSou 检索意外失败: %v", err)
	}
	if len(cands) != 2 {
		t.Fatalf("过滤后候选数应为 2，实际 %d: %+v", len(cands), cands)
	}
	if cands[0].Type != ResourceType115 || cands[0].Password != "1111" || strings.Contains(cands[0].URL, "password=") {
		t.Fatalf("115 候选提取码未正确分离: %+v", cands[0])
	}
	if cands[1].Type != ResourceTypeMagnet || cands[1].InfoHash != "1234567890abcdef" {
		t.Fatalf("磁力候选解析不符: %+v", cands[1])
	}

	empty, err := p.Search(context.Background(), "零命中", nil)
	if err != nil || len(empty) != 0 {
		t.Fatalf("零命中响应应正常返回空列表，实际 len=%d err=%v", len(empty), err)
	}
}

func TestProwlarrAndHaiSouProviders(t *testing.T) {
	prowlarrSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Api-Key") != "secret-prowlarr-key" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"title":"Dune.2021.2160p","indexer":"PT1","protocol":"torrent","infoHash":"AABBCCDDEEFF","seeders":42,"size":1024000,"downloadUrl":"https://pt1.local/1.torrent"},
			{"title":"Dune.dup","indexer":"PT2","protocol":"torrent","infoHash":"aabbccddeeff","seeders":10,"size":1024000},
			{"title":"Dune.magnet","indexer":"PT3","protocol":"torrent","downloadUrl":"magnet:?xt=urn:btih:998877665544"},
			{"title":"Dune.usenet","indexer":"NZB","protocol":"usenet","infoHash":"112233"},
			{"title":"Dune.httpOnly","indexer":"PT4","protocol":"torrent","downloadUrl":"https://pt4.local/nohash.torrent"}
		]`))
	}))
	defer prowlarrSrv.Close()

	pw := NewProwlarrProvider(prowlarrSrv.URL, "secret-prowlarr-key", nil)
	pwCands, err := pw.Search(context.Background(), "Dune", []string{ResourceTypeMagnet})
	if err != nil {
		t.Fatalf("Prowlarr 检索失败: %v", err)
	}
	if len(pwCands) != 2 {
		t.Fatalf("Prowlarr 应去重并过滤非 magnet 后剩 2 条，实际 %d", len(pwCands))
	}
	if pwCands[0].InfoHash != "aabbccddeeff" || pwCands[0].Seeders == nil || *pwCands[0].Seeders != 42 {
		t.Fatalf("Prowlarr 候选字段解析不符: %+v", pwCands[0])
	}

	var hsCalls atomic.Int32
	haiSouSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("apikey") != "hs-secret-9999" {
			http.Error(w, "bad key", http.StatusForbidden)
			return
		}
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		call := hsCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if call == 1 {
			_, _ = w.Write([]byte(`{"code":0,"result":{"items":[
				{"platform":"quark","shareUrl":"https://pan.quark.cn/s/hs001","sharePwd":"6688","highlightedTitle":"<span class=\"highlight\">沙丘</span> 2160p","fileCount":3,"sizeBytes":2048},
				{"platform":"baidu","shareUrl":"https://pan.baidu.com/s/bad","title":"不支持盘"}
			]}}`))
			return
		}
		// 模拟额度耗尽触发熔断。
		_, _ = w.Write([]byte(`{"code":1005,"result":{}}`))
	}))
	defer haiSouSrv.Close()

	hs := NewHaiSouProvider("hs-secret-9999", haiSouSrv.URL, nil)
	hsCands, err := hs.Search(context.Background(), "沙丘", []string{ResourceTypeQuark})
	if err != nil {
		t.Fatalf("HaiSou 检索失败: %v", err)
	}
	if len(hsCands) != 1 || hsCands[0].Title != "沙丘 2160p" || hsCands[0].Password != "6688" {
		t.Fatalf("HaiSou 解析不符: %+v", hsCands)
	}
	// 第二次返回 1005 触发当日熔断；第三次应直接拦截不发 HTTP。
	if _, err := hs.Search(context.Background(), "沙丘", nil); err == nil {
		t.Fatalf("期望返回 1005 额度不足错误")
	}
	if _, err := hs.Search(context.Background(), "沙丘", nil); err == nil {
		t.Fatalf("期望命中当日熔断")
	}
	if hsCalls.Load() != 2 {
		t.Fatalf("熔断后不应继续发请求，实际请求次数 %d", hsCalls.Load())
	}
}

type stubPanicSource struct{ name string }

func (s stubPanicSource) Name() string { return s.name }
func (s stubPanicSource) Search(_ context.Context, _ string, _ []string) ([]ResourceCandidate, error) {
	panic("模拟源内部崩溃")
}

func TestSearchAllSourcesIsolation(t *testing.T) {
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"code":0,"data":{"results":[{"title":"星际穿越","channel":"chA","links":[{"type":"quark","url":"https://pan.quark.cn/s/shared1?pwd=aaaa"}]}]}}`))
	}))
	defer okSrv.Close()

	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "upstream down", http.StatusBadGateway)
	}))
	defer badSrv.Close()

	pOK := NewPanSouProvider(okSrv.URL, func(pp *PanSouProvider) { pp.MaxAttempts = 1; pp.PollInterval = 0 })
	pBad := NewPanSouProvider(badSrv.URL, func(pp *PanSouProvider) { pp.MaxAttempts = 1; pp.PollInterval = 0 })

	agg := SearchAllSources(context.Background(), []ResourceSource{pOK, pBad, stubPanicSource{name: "panic-src"}}, "星际穿越", nil)
	if len(agg.Candidates) != 1 {
		t.Fatalf("单源故障或 panic 不得影响健康源结果，实际候选 %d", len(agg.Candidates))
	}
	if len(agg.Health) != 3 {
		t.Fatalf("健康报告数量应为 3，实际 %d", len(agg.Health))
	}
	if agg.Health[0].Status != SourceHealthHealthy {
		t.Fatalf("第 0 个源应健康，实际 %+v", agg.Health[0])
	}
	if agg.Health[1].Status == SourceHealthHealthy || agg.Health[2].Status == SourceHealthHealthy {
		t.Fatalf("故障源与 panic 源应标记异常，实际 %+v", agg.Health)
	}
}

func TestJevClientAndDegradation(t *testing.T) {
	secret := "sk-jev-super-secret-token"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+secret {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"model":"jev-latest","answers":{"c0":{"noul":0.92},"n0":{"noul":0.02},"c1":{"noul":0.15},"n1":{"noul":0.98}},"usage":{"input_tokens":120,"cost":0.001}}`))
	}))
	defer srv.Close()

	client := NewJevClient(secret, srv.URL, nil)
	res := client.JudgeCandidates(context.Background(), JevJudgeInput{
		Target: JevTarget{Kind: "movie", Title: "沙丘", Aliases: []string{"Dune"}},
		Candidates: []JevCandidateInput{
			{ID: "a", Title: "Dune.2021.2160p"},
			{ID: "b", Title: "R18 成人版"},
		},
	})
	if res.Degraded {
		t.Fatalf("正常响应不应降级: %+v", res)
	}
	if res.Scores["a"] != 0.92 || res.Scores["b"] != 0.15 {
		t.Fatalf("分值解析不符: %+v", res.Scores)
	}
	n := res.NSFW["b"]
	idScore := res.Scores["b"]
	if !IsNSFWDrop(&n, &idScore) {
		t.Fatalf("高成人分候选应被拦截")
	}
	if !TitleContainsTarget("《ＤＵＮＥ》2021 4K", JevTarget{Title: "沙丘", Aliases: []string{"Dune"}}) {
		t.Fatalf("全角英文标题应命中防误杀保底")
	}

	health := client.ProbeHealth(context.Background())
	if !health.Healthy {
		t.Fatalf("健康探针应通过: %+v", health)
	}

	// 错误与密钥脱敏降级验证。
	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	defer failSrv.Close()
	failClient := NewJevClient(secret, failSrv.URL, nil)
	degraded := failClient.JudgeCandidates(context.Background(), JevJudgeInput{
		Target:     JevTarget{Kind: "movie", Title: "沙丘"},
		Candidates: []JevCandidateInput{{ID: "x", Title: "x"}},
	})
	if !degraded.Degraded {
		t.Fatalf("上游 500 应优雅降级")
	}
	if strings.Contains(degraded.Reason, secret) {
		t.Fatalf("降级原因严禁泄露密钥: %s", degraded.Reason)
	}
}

func TestAssrtBangumiAndIMDbClients(t *testing.T) {
	token := "assrt-secret-token-xyz"
	assrtSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/sub/search":
			if r.URL.Query().Get("q") == "empty" {
				// 伪射手无结果时 subs 是空对象 {}。
				_, _ = w.Write([]byte(`{"status":0,"sub":{"subs":{}}}`))
				return
			}
			_, _ = w.Write([]byte(`{"status":0,"sub":{"subs":[{"id":42,"native_name":"沙丘","videoname":"Dune.2021.Forced","lang":{"desc":"英 简 双语"},"vote_score":9.1,"release_site":"YYeTs","upload_time":"2026-01-01"}]}}`))
		case "/sub/detail":
			_, _ = w.Write([]byte(`{"status":0,"sub":{"subs":[{"filelist":[{"f":"Dune.2021.chs.forced.srt","url":"https://dl.example/1.srt"}]}]}}`))
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer assrtSrv.Close()

	assrt := NewAssrtClient(token, assrtSrv.URL, nil)
	subs := assrt.Search(context.Background(), "沙丘")
	if len(subs) != 1 || !subs[0].IsForced || len(subs[0].Languages) == 0 {
		t.Fatalf("伪射手字幕解析不符: %+v", subs)
	}
	if empty := assrt.Search(context.Background(), "empty"); len(empty) != 0 {
		t.Fatalf("subs 为空对象时应返回空列表")
	}
	files := assrt.Detail(context.Background(), 42)
	if len(files) != 1 || !files[0].IsForced {
		t.Fatalf("字幕详情文件解析不符: %+v", files)
	}
	if scrubbed := ScrubAssrtToken("请求失败 token="+token, token); strings.Contains(scrubbed, token) {
		t.Fatalf("Assrt 令牌脱敏失败: %s", scrubbed)
	}

	bgmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v0/search/subjects":
			_, _ = w.Write([]byte(`{"data":[{"id":1001,"name":"Frieren","name_cn":"葬送的芙莉莲","date":"2023-09-29","rating":{"score":8.8,"total":5000}}]}`))
		case "/v0/episodes":
			_, _ = w.Write([]byte(`{"data":[{"id":9001,"type":0,"sort":1,"ep":1,"name":"冒険の終わり","name_cn":"冒险的终结","airdate":"2023-09-29","duration":"00:24:00"}]}`))
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer bgmSrv.Close()

	bgm := NewBangumiClient(bgmSrv.URL, nil)
	subjects := bgm.SearchSubjects(context.Background(), "芙莉莲", 5)
	if len(subjects) != 1 || subjects[0].ID != 1001 || subjects[0].Year == nil || *subjects[0].Year != 2023 {
		t.Fatalf("Bangumi 搜索解析不符: %+v", subjects)
	}
	eps := bgm.GetEpisodes(context.Background(), 1001, 0, 50, 0)
	if len(eps) != 1 || eps[0].NameCN != "冒险的终结" {
		t.Fatalf("Bangumi 分集解析不符: %+v", eps)
	}

	imdbSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet {
			_, _ = w.Write([]byte(`{"d":[{"id":"tt1160419"},{"id":"nm0000001"}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"data":{"titles":[{"id":"tt1160419","titleText":{"text":"Dune"},"originalTitleText":{"text":"Dune"},"releaseYear":{"year":2021},"titleType":{"id":"movie"},"ratingsSummary":{"aggregateRating":8.0,"voteCount":900000}}]}}`))
	}))
	defer imdbSrv.Close()

	imdb := NewIMDbClient(imdbSrv.URL, imdbSrv.URL+"/graphql", nil)
	matched, ok := imdb.MapTitleToIMDbID(context.Background(), "Dune", 2021, "movie")
	if !ok || matched == nil || matched.ID != "tt1160419" || matched.Rating == nil || *matched.Rating != 8.0 {
		t.Fatalf("IMDb 映射结果不符: ok=%v item=%+v", ok, matched)
	}
}

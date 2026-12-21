package api

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/torwin-job/musik/player/internal/db"
)

type mcpCatalogPick struct {
	Row    db.CatalogTrack
	Artist string
}

func normalizeSearch(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(s), " "))
}

func (s *Server) catalogRows() ([]db.CatalogTrack, error) {
	return s.Store.ListCatalogTracksLimit(0)
}

func trackRowJSON(row db.CatalogTrack) map[string]any {
	out := map[string]any{
		"id": row.ID, "title": row.Title, "artist": row.Artist, "artists": row.Artists,
		"album": row.Album, "album_artist": row.AlbumArtist, "duration": row.Duration,
		"status": row.Status, "plays": row.Plays, "early_skips": row.EarlySkips,
		"stream": "/api/stream/" + strconv.FormatInt(row.ID, 10),
	}
	if row.Artwork != "" {
		out["artwork"] = "/api/artwork/" + strconv.FormatInt(row.ID, 10)
	}
	if row.LastPlayedAt != "" {
		out["last_played_at"] = row.LastPlayedAt
	}
	return out
}

func rowArtistNames(row db.CatalogTrack) []string {
	if len(row.Artists) > 0 {
		return row.Artists
	}
	if strings.TrimSpace(row.Artist) != "" {
		return []string{row.Artist}
	}
	return nil
}

func findCatalogMatch(rows []db.CatalogTrack, kind, query, artistFilter string) (*mcpCatalogPick, error) {
	q := normalizeSearch(query)
	if q == "" {
		return nil, newToolErr("query_required", "нужен query или точный id/имя")
	}
	artistFilter = normalizeSearch(artistFilter)
	for i := range rows {
		row := rows[i]
		switch kind {
		case "track":
			hay := normalizeSearch(row.Title + " " + row.Artist + " " + row.Album)
			if strings.Contains(hay, q) && (artistFilter == "" || strings.Contains(normalizeSearch(row.Artist), artistFilter)) {
				return &mcpCatalogPick{Row: row, Artist: row.Artist}, nil
			}
		case "artist":
			for _, name := range rowArtistNames(row) {
				if strings.Contains(normalizeSearch(name), q) || strings.Contains(q, normalizeSearch(name)) {
					return &mcpCatalogPick{Row: row, Artist: name}, nil
				}
			}
		case "album":
			if row.Album == "" || !strings.Contains(normalizeSearch(row.Album), q) {
				continue
			}
			albumArtist := row.AlbumArtist
			if albumArtist == "" {
				albumArtist = row.Artist
			}
			if artistFilter != "" && !strings.Contains(normalizeSearch(albumArtist), artistFilter) &&
				!strings.Contains(normalizeSearch(row.Artist), artistFilter) {
				continue
			}
			return &mcpCatalogPick{Row: row, Artist: albumArtist}, nil
		}
	}
	return nil, newToolErr("not_found", "в библиотеке ничего не найдено по запросу: "+query)
}

// ---- read tools ----

type mcpLibrarySearchInput struct {
	Query string `json:"query" jsonschema:"поисковый запрос по названию, артисту или альбому"`
	Type  string `json:"type,omitempty" jsonschema:"all, track, artist или album (по умолчанию all)"`
	Limit *int   `json:"limit,omitempty" jsonschema:"сколько результатов на категорию (1-50, по умолчанию 20)"`
}

type mcpEmptyInput struct{}

func (s *Server) registerMCPReadTools(srv *mcp.Server, auth db.MCPAuth) {
	addMCPTool(srv, s, auth, string(db.MCPScopeRead), &mcp.Tool{
		Name:        "library_search",
		Description: "Найти треки, артистов и альбомы в своей библиотеке musik по подстроке.",
		Annotations: scopeToolAnnotations(true),
	}, func(ctx context.Context, bound *Server, _ db.MCPAuth, in mcpLibrarySearchInput) (any, string, error) {
		typ := strings.ToLower(strings.TrimSpace(in.Type))
		if typ == "" {
			typ = "all"
		}
		if typ != "all" && typ != "track" && typ != "artist" && typ != "album" {
			return nil, "", newToolErr("bad_type", "type должен быть all, track, artist или album")
		}
		limit := 20
		if in.Limit != nil {
			limit = *in.Limit
		}
		if limit < 1 {
			limit = 20
		}
		if limit > 50 {
			limit = 50
		}
		q := normalizeSearch(in.Query)
		if q == "" {
			return nil, "", newToolErr("query_required", "укажи query")
		}
		rows, err := bound.catalogRows()
		if err != nil {
			return nil, "", err
		}
		type artistHit struct {
			Artist       string
			Tracks       int
			CoverTrackID int64
			HasArtwork   bool
		}
		type albumHit struct {
			Artist       string
			Album        string
			Tracks       int
			CoverTrackID int64
			HasArtwork   bool
		}
		tracks := []map[string]any{}
		artists := map[string]*artistHit{}
		albums := map[string]*albumHit{}
		for _, row := range rows {
			hay := normalizeSearch(row.Title + " " + row.Artist + " " + row.Album)
			if !strings.Contains(hay, q) {
				continue
			}
			if typ == "all" || typ == "track" {
				if len(tracks) < limit && strings.Contains(normalizeSearch(row.Title+" "+row.Artist+" "+row.Album), q) {
					tracks = append(tracks, trackRowJSON(row))
				}
			}
			if typ == "all" || typ == "artist" {
				for _, name := range rowArtistNames(row) {
					key := normalizeSearch(name)
					if key == "" || !strings.Contains(key, q) {
						continue
					}
					hit := artists[key]
					if hit == nil {
						hit = &artistHit{Artist: name, CoverTrackID: row.ID, HasArtwork: row.Artwork != ""}
						artists[key] = hit
					}
					hit.Tracks++
				}
			}
			if typ == "all" || typ == "album" {
				if row.Album == "" {
					continue
				}
				albumArtist := row.AlbumArtist
				if albumArtist == "" {
					albumArtist = row.Artist
				}
				if !strings.Contains(normalizeSearch(row.Album+" "+albumArtist), q) {
					continue
				}
				key := normalizeSearch(albumArtist) + "\x00" + normalizeSearch(row.Album)
				hit := albums[key]
				if hit == nil {
					hit = &albumHit{Artist: albumArtist, Album: row.Album, CoverTrackID: row.ID, HasArtwork: row.Artwork != ""}
					albums[key] = hit
				}
				hit.Tracks++
			}
		}
		artistList := make([]map[string]any, 0, len(artists))
		for _, hit := range artists {
			item := map[string]any{
				"artist": hit.Artist, "tracks": hit.Tracks, "cover_track_id": hit.CoverTrackID,
			}
			if hit.HasArtwork {
				item["artwork"] = "/api/artwork/" + strconv.FormatInt(hit.CoverTrackID, 10)
			}
			artistList = append(artistList, item)
		}
		sort.Slice(artistList, func(i, j int) bool {
			ai, _ := artistList[i]["tracks"].(int)
			aj, _ := artistList[j]["tracks"].(int)
			if ai != aj {
				return ai > aj
			}
			return mapString(artistList[i], "artist") < mapString(artistList[j], "artist")
		})
		if len(artistList) > limit {
			artistList = artistList[:limit]
		}
		albumList := make([]map[string]any, 0, len(albums))
		for _, hit := range albums {
			item := map[string]any{
				"artist": hit.Artist, "album": hit.Album, "tracks": hit.Tracks,
				"cover_track_id": hit.CoverTrackID,
			}
			if hit.HasArtwork {
				item["artwork"] = "/api/artwork/" + strconv.FormatInt(hit.CoverTrackID, 10)
			}
			albumList = append(albumList, item)
		}
		sort.Slice(albumList, func(i, j int) bool {
			ai, _ := albumList[i]["tracks"].(int)
			aj, _ := albumList[j]["tracks"].(int)
			if ai != aj {
				return ai > aj
			}
			return mapString(albumList[i], "album") < mapString(albumList[j], "album")
		})
		if len(albumList) > limit {
			albumList = albumList[:limit]
		}
		out := map[string]any{"query": in.Query, "tracks": tracks, "artists": artistList, "albums": albumList}
		text := fmt.Sprintf("Найдено: %d треков, %d артистов, %d альбомов.", len(tracks), len(artistList), len(albumList))
		return out, text, nil
	})

	addMCPTool(srv, s, auth, string(db.MCPScopeRead), &mcp.Tool{
		Name:        "get_now_playing",
		Description: "Показать, что сейчас играет или где остановился плеер: состояние, трек, сессия, очередь и устройство.",
		Annotations: scopeToolAnnotations(true),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, _ mcpEmptyInput) (any, string, error) {
		out := map[string]any{"state": nil, "session": nil}
		st, ok, err := bound.Store.LoadPlaybackState()
		if err != nil {
			return nil, "", err
		}
		if !ok || st.TrackID == 0 {
			return out, "Сейчас ничего не играет и сохранённой позиции нет.", nil
		}
		out["state"] = st
		out["track"] = bound.trackJSON(st.TrackID)
		if st.DeviceID != "" {
			if dev, err := bound.Store.GetDevice(ctx, st.DeviceID); err == nil && dev != nil {
				out["device"] = deviceJSON(*dev)
			}
		}
		if st.SessionID != "" {
			if data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/now", nil, url.Values{"session_id": {st.SessionID}}, nil); err == nil {
				out["session"] = data
			}
		}
		track := bound.trackJSON(st.TrackID)
		text := "Сейчас: " + describeTrack(asMap(track))
		if st.Playing {
			text += " (играет)"
		} else {
			text += " (на паузе)"
		}
		return out, text, nil
	})

	addMCPTool(srv, s, auth, string(db.MCPScopeRead), &mcp.Tool{
		Name:        "list_devices",
		Description: "Список подключённых устройств профиля: онлайн-статус, возможности и активное устройство.",
		Annotations: scopeToolAnnotations(true),
	}, func(ctx context.Context, bound *Server, _ db.MCPAuth, _ mcpEmptyInput) (any, string, error) {
		devices, err := bound.Store.ListDevices(ctx)
		if err != nil {
			return nil, "", err
		}
		outDevices := make([]map[string]any, 0, len(devices))
		online := 0
		for _, d := range devices {
			if deviceOnline(d.LastSeenAt) {
				online++
			}
			outDevices = append(outDevices, deviceJSON(d))
		}
		out := map[string]any{"devices": outDevices, "count": len(outDevices), "online": online}
		if st, ok, err := bound.Store.LoadPlaybackState(); err == nil && ok {
			out["playback"] = st
			if st.DeviceID != "" {
				out["active_device_id"] = st.DeviceID
			}
		}
		text := fmt.Sprintf("Устройств: %d, онлайн: %d.", len(outDevices), online)
		return out, text, nil
	})

	addMCPTool(srv, s, auth, string(db.MCPScopeRead), &mcp.Tool{
		Name:        "list_mixes",
		Description: "Полка миксов профиля: для вас, на сегодня, избранное, потом, новинки, недельный и будни.",
		Annotations: scopeToolAnnotations(true),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, _ mcpEmptyInput) (any, string, error) {
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/mixes", nil, nil, nil)
		if err != nil {
			return nil, "", err
		}
		return data, "Полка миксов получена.", nil
	})

	type playlistListInput struct {
		Type string `json:"type,omitempty" jsonschema:"фильтр типов через запятую: manual, smart (по умолчанию свои плейлисты)"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopeRead), &mcp.Tool{
		Name:        "list_playlists",
		Description: "Список плейлистов профиля.",
		Annotations: scopeToolAnnotations(true),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in playlistListInput) (any, string, error) {
		var q url.Values
		if strings.TrimSpace(in.Type) != "" {
			q = url.Values{"type": {strings.TrimSpace(in.Type)}}
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/playlists", nil, q, nil)
		if err != nil {
			return nil, "", err
		}
		return data, "Список плейлистов получен.", nil
	})

	type playlistGetInput struct {
		PlaylistID int64 `json:"playlist_id" jsonschema:"id плейлиста"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopeRead), &mcp.Tool{
		Name:        "get_playlist",
		Description: "Показать плейлист и его треки по id.",
		Annotations: scopeToolAnnotations(true),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in playlistGetInput) (any, string, error) {
		if in.PlaylistID <= 0 {
			return nil, "", newToolErr("playlist_id", "нужен playlist_id")
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/playlists/{id}", map[string]string{"id": strconv.FormatInt(in.PlaylistID, 10)}, nil, nil)
		if err != nil {
			return nil, "", err
		}
		return data, "Плейлист получен.", nil
	})

	type favoritesInput struct {
		Type string `json:"type,omitempty" jsonschema:"track, artist или album (необязательно)"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopeRead), &mcp.Tool{
		Name:        "get_favorites",
		Description: "Избранные треки, артисты и альбомы профиля.",
		Annotations: scopeToolAnnotations(true),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in favoritesInput) (any, string, error) {
		var q url.Values
		if strings.TrimSpace(in.Type) != "" {
			q = url.Values{"type": {strings.TrimSpace(in.Type)}}
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/favorites", nil, q, nil)
		if err != nil {
			return nil, "", err
		}
		return data, "Избранное получено.", nil
	})

	addMCPTool(srv, s, auth, string(db.MCPScopeRead), &mcp.Tool{
		Name:        "recommend_favorites",
		Description: "Микс рекомендаций на основе избранных треков, артистов и альбомов.",
		Annotations: scopeToolAnnotations(true),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, _ mcpEmptyInput) (any, string, error) {
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/recommend/favorites", nil, nil, nil)
		if err != nil {
			return nil, "", err
		}
		text := "Рекомендации по избранному получены."
		if m := asMap(data); m != nil && m["empty"] == true {
			text = "Избранное пусто — сначала добавь любимые треки, артистов или альбомы."
		}
		return data, text, nil
	})

	type recommendSimilarInput struct {
		Type    string `json:"type" jsonschema:"track, artist или album"`
		TrackID *int64 `json:"track_id,omitempty" jsonschema:"id трека для type=track"`
		Artist  string `json:"artist,omitempty" jsonschema:"артист для type=artist или album"`
		Album   string `json:"album,omitempty" jsonschema:"альбом для type=album"`
		Limit   *int   `json:"limit,omitempty" jsonschema:"сколько треков (1-50, по умолчанию 20)"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopeRead), &mcp.Tool{
		Name:        "recommend_similar",
		Description: "Похожие треки от трека, артиста или альбома.",
		Annotations: scopeToolAnnotations(true),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in recommendSimilarInput) (any, string, error) {
		q := url.Values{}
		typ := strings.ToLower(strings.TrimSpace(in.Type))
		if typ == "" {
			typ = "track"
		}
		q.Set("type", typ)
		if in.TrackID != nil {
			q.Set("track_id", strconv.FormatInt(*in.TrackID, 10))
		}
		if strings.TrimSpace(in.Artist) != "" {
			q.Set("artist", strings.TrimSpace(in.Artist))
		}
		if strings.TrimSpace(in.Album) != "" {
			q.Set("album", strings.TrimSpace(in.Album))
		}
		if in.Limit != nil {
			q.Set("limit", strconv.Itoa(*in.Limit))
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/recommend/seed", nil, q, nil)
		if err != nil {
			return nil, "", err
		}
		return data, "Похожие треки получены.", nil
	})
}

// ---- playback control tools ----

func runDeviceCommand(ctx context.Context, bound *Server, action string, payload any, deviceID string, wait *int) (any, string, error) {
	device, err := bound.mcpSelectDevice(ctx, action, deviceID)
	if err != nil {
		return nil, "", err
	}
	outcome, err := bound.enqueueCommandWait(ctx, device.DeviceID, action, payload, mcpWaitSeconds(wait, 5))
	if err != nil {
		return nil, "", err
	}
	out := map[string]any{"device": deviceJSON(device), "command": outcome}
	status := mapString(outcome, "status")
	text := fmt.Sprintf("Команда %s для устройства «%s»: %s.", action, device.Name, status)
	if status == "acked" {
		text = fmt.Sprintf("Готово: %s на устройстве «%s».", action, device.Name)
	} else if status != "" {
		text = fmt.Sprintf("Команда %s отправлена на «%s», устройство ещё не подтвердило (%s).", action, device.Name, status)
	}
	return out, text, nil
}

type mcpPlayInput struct {
	Kind         string `json:"kind" jsonschema:"track, artist, album, playlist, mix, radio, recommendations, favorites или later"`
	DeviceID     string `json:"device_id,omitempty" jsonschema:"id устройства из list_devices; не указан — последнее активное онлайн-устройство"`
	Query        string `json:"query,omitempty" jsonschema:"поиск по библиотеке для kind=track/artist/album, если id/имя не указаны"`
	TrackID      *int64 `json:"track_id,omitempty" jsonschema:"id трека для kind=track"`
	Artist       string `json:"artist,omitempty" jsonschema:"артист для kind=artist или album"`
	Album        string `json:"album,omitempty" jsonschema:"альбом для kind=album"`
	PlaylistID   *int64 `json:"playlist_id,omitempty" jsonschema:"id плейлиста для kind=playlist"`
	MixKind      string `json:"mix_kind,omitempty" jsonschema:"kind микса из list_mixes (for_you, daily, favorites, later, ...)"`
	SeedType     string `json:"seed_type,omitempty" jsonschema:"для radio: track/artist/album/forgotten; для recommendations: track/artist/album или favorites"`
	SeedTrackID  *int64 `json:"seed_track_id,omitempty" jsonschema:"id трека-семени для radio/recommendations"`
	SeedArtist   string `json:"seed_artist,omitempty" jsonschema:"артист-семя для radio/recommendations"`
	SeedAlbum    string `json:"seed_album,omitempty" jsonschema:"альбом-семя для radio/recommendations"`
	Proximity    string `json:"proximity,omitempty" jsonschema:"для radio: closer или wider"`
	StartIndex   *int   `json:"start_index,omitempty" jsonschema:"стартовая позиция в плейлисте или миксе"`
	StartTrackID *int64 `json:"start_track_id,omitempty" jsonschema:"стартовый трек в плейлисте или миксе"`
	Limit        *int   `json:"limit,omitempty" jsonschema:"сколько треков взять для recommendations (1-50)"`
	Autoplay     *bool  `json:"autoplay,omitempty" jsonschema:"включить звук сразу (по умолчанию true)"`
	WaitSeconds  *int   `json:"wait_seconds,omitempty" jsonschema:"сколько секунд ждать подтверждения устройства (0-15, по умолчанию 5)"`
}

func (s *Server) mcpSessionForRecommendations(ctx context.Context, auth db.MCPAuth, in mcpPlayInput, rows []db.CatalogTrack) (map[string]any, error) {
	seedType := strings.ToLower(strings.TrimSpace(in.SeedType))
	q := url.Values{}
	if seedType == "" {
		seedType = "favorites"
	}
	if seedType == "favorites" {
		data, err := s.mcpInvoke(ctx, auth, http.MethodGet, "/api/recommend/favorites", nil, nil, nil)
		if err != nil {
			return nil, err
		}
		if m := asMap(data); m != nil && m["empty"] == true {
			return nil, newToolErr("empty", "избранное пусто — рекомендации по избранному недоступны")
		}
		ids := extractTrackIDs(data)
		if len(ids) == 0 {
			return nil, newToolErr("empty", "рекомендации пусты")
		}
		if in.Limit != nil && *in.Limit > 0 && *in.Limit < len(ids) {
			ids = ids[:*in.Limit]
		}
		res, err := s.mcpInvoke(ctx, auth, http.MethodPost, "/api/play", nil, nil, map[string]any{"track_ids": ids, "name": "Рекомендации"})
		if err != nil {
			return nil, err
		}
		return asMap(res), nil
	}
	q.Set("type", seedType)
	if in.Limit != nil {
		q.Set("limit", strconv.Itoa(*in.Limit))
	}
	switch seedType {
	case "track":
		id := int64(0)
		if in.SeedTrackID != nil {
			id = *in.SeedTrackID
		} else if in.TrackID != nil {
			id = *in.TrackID
		}
		if id == 0 && strings.TrimSpace(in.Query) != "" {
			pick, err := findCatalogMatch(rows, "track", in.Query, in.Artist)
			if err != nil {
				return nil, err
			}
			id = pick.Row.ID
		}
		if id == 0 {
			return nil, newToolErr("seed_track_id", "для recommendations с seed_type=track нужен seed_track_id")
		}
		q.Set("track_id", strconv.FormatInt(id, 10))
	case "artist":
		artist := strings.TrimSpace(in.SeedArtist)
		if artist == "" && strings.TrimSpace(in.Query) != "" {
			pick, err := findCatalogMatch(rows, "artist", in.Query, "")
			if err != nil {
				return nil, err
			}
			artist = pick.Artist
		}
		if artist == "" {
			return nil, newToolErr("seed_artist", "для recommendations с seed_type=artist нужен seed_artist")
		}
		q.Set("artist", artist)
	case "album":
		album := strings.TrimSpace(in.SeedAlbum)
		artist := strings.TrimSpace(in.SeedArtist)
		if album == "" && strings.TrimSpace(in.Query) != "" {
			pick, err := findCatalogMatch(rows, "album", in.Query, artist)
			if err != nil {
				return nil, err
			}
			album = pick.Row.Album
			artist = pick.Artist
		}
		if album == "" {
			return nil, newToolErr("seed_album", "для recommendations с seed_type=album нужен seed_album")
		}
		q.Set("album", album)
		if artist != "" {
			q.Set("artist", artist)
		}
	default:
		return nil, newToolErr("bad_seed_type", "seed_type должен быть favorites, track, artist или album")
	}
	data, err := s.mcpInvoke(ctx, auth, http.MethodGet, "/api/recommend/seed", nil, q, nil)
	if err != nil {
		return nil, err
	}
	ids := extractTrackIDs(data)
	if len(ids) == 0 {
		return nil, newToolErr("empty", "похожих треков не найдено")
	}
	res, err := s.mcpInvoke(ctx, auth, http.MethodPost, "/api/play", nil, nil, map[string]any{"track_ids": ids, "name": "Рекомендации"})
	if err != nil {
		return nil, err
	}
	return asMap(res), nil
}

func (s *Server) registerMCPControlTools(srv *mcp.Server, auth db.MCPAuth) {
	addMCPTool(srv, s, auth, string(db.MCPScopeControl), &mcp.Tool{
		Name:        "play",
		Description: "Включить музыку: трек, артиста, альбом, плейлист, микс, радио, рекомендации, избранное или «потом». Создаёт сессию и отправляет play_session на выбранное онлайн-устройство.",
		Annotations: scopeToolAnnotations(false),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in mcpPlayInput) (any, string, error) {
		kind := strings.ToLower(strings.TrimSpace(in.Kind))
		if kind == "" {
			return nil, "", newToolErr("kind_required", "укажи kind")
		}
		// Choose the device before mutating the session, so a missing/offline
		// device returns an error without changing what is prepared.
		device, err := bound.mcpSelectDevice(ctx, "play_session", strings.TrimSpace(in.DeviceID))
		if err != nil {
			return nil, "", err
		}
		var payload any
		switch kind {
		case "track":
			id := int64(0)
			if in.TrackID != nil {
				id = *in.TrackID
			}
			if id == 0 && strings.TrimSpace(in.Query) != "" {
				rows, err := bound.catalogRows()
				if err != nil {
					return nil, "", err
				}
				pick, err := findCatalogMatch(rows, "track", in.Query, in.Artist)
				if err != nil {
					return nil, "", err
				}
				id = pick.Row.ID
			}
			if id == 0 {
				return nil, "", newToolErr("track_id", "для kind=track нужен track_id или query")
			}
			body := map[string]any{"track_id": id}
			payload, err = bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/play", nil, nil, body)
		case "artist":
			artist := strings.TrimSpace(in.Artist)
			if artist == "" && strings.TrimSpace(in.Query) != "" {
				rows, err := bound.catalogRows()
				if err != nil {
					return nil, "", err
				}
				pick, err := findCatalogMatch(rows, "artist", in.Query, "")
				if err != nil {
					return nil, "", err
				}
				artist = pick.Artist
			}
			if artist == "" {
				return nil, "", newToolErr("artist_required", "для kind=artist нужен artist или query")
			}
			body := map[string]any{"artist": artist}
			if in.StartIndex != nil {
				body["start_index"] = *in.StartIndex
			}
			if in.StartTrackID != nil {
				body["start_track_id"] = *in.StartTrackID
			}
			payload, err = bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/play", nil, nil, body)
		case "album":
			artist := strings.TrimSpace(in.Artist)
			album := strings.TrimSpace(in.Album)
			if album == "" && strings.TrimSpace(in.Query) != "" {
				rows, err := bound.catalogRows()
				if err != nil {
					return nil, "", err
				}
				pick, err := findCatalogMatch(rows, "album", in.Query, artist)
				if err != nil {
					return nil, "", err
				}
				album = pick.Row.Album
				if artist == "" {
					artist = pick.Artist
				}
			}
			if album == "" {
				return nil, "", newToolErr("album_required", "для kind=album нужен album или query")
			}
			body := map[string]any{"album": album}
			if artist != "" {
				body["artist"] = artist
			}
			if in.StartIndex != nil {
				body["start_index"] = *in.StartIndex
			}
			if in.StartTrackID != nil {
				body["start_track_id"] = *in.StartTrackID
			}
			payload, err = bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/play", nil, nil, body)
		case "playlist":
			if in.PlaylistID == nil || *in.PlaylistID <= 0 {
				return nil, "", newToolErr("playlist_id", "для kind=playlist нужен playlist_id")
			}
			body := map[string]any{}
			if in.StartIndex != nil {
				body["start_index"] = *in.StartIndex
			}
			if in.StartTrackID != nil {
				body["start_track_id"] = *in.StartTrackID
			}
			payload, err = bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists/{id}/play",
				map[string]string{"id": strconv.FormatInt(*in.PlaylistID, 10)}, nil, body)
		case "mix":
			mixKind := strings.TrimSpace(in.MixKind)
			if mixKind == "" {
				return nil, "", newToolErr("mix_kind", "для kind=mix нужен mix_kind из list_mixes")
			}
			body := map[string]any{}
			if in.StartIndex != nil {
				body["start_index"] = *in.StartIndex
			}
			if in.StartTrackID != nil {
				body["start_track_id"] = *in.StartTrackID
			}
			payload, err = bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/mixes/{kind}/play",
				map[string]string{"kind": mixKind}, nil, body)
		case "radio":
			seedType := strings.ToLower(strings.TrimSpace(in.SeedType))
			body := map[string]any{}
			switch seedType {
			case "forgotten":
				body["station"] = "forgotten"
			case "track":
				id := int64(0)
				if in.SeedTrackID != nil {
					id = *in.SeedTrackID
				} else if in.TrackID != nil {
					id = *in.TrackID
				}
				if id == 0 && strings.TrimSpace(in.Query) != "" {
					rows, err := bound.catalogRows()
					if err != nil {
						return nil, "", err
					}
					pick, err := findCatalogMatch(rows, "track", in.Query, in.Artist)
					if err != nil {
						return nil, "", err
					}
					id = pick.Row.ID
				}
				if id == 0 {
					return nil, "", newToolErr("seed_track_id", "для radio с seed_type=track нужен seed_track_id")
				}
				body["seed_track_id"] = id
			case "artist":
				artist := strings.TrimSpace(in.SeedArtist)
				if artist == "" && strings.TrimSpace(in.Query) != "" {
					rows, err := bound.catalogRows()
					if err != nil {
						return nil, "", err
					}
					pick, err := findCatalogMatch(rows, "artist", in.Query, "")
					if err != nil {
						return nil, "", err
					}
					artist = pick.Artist
				}
				if artist == "" {
					return nil, "", newToolErr("seed_artist", "для radio с seed_type=artist нужен seed_artist")
				}
				body["seed_artist"] = artist
			case "album":
				album := strings.TrimSpace(in.SeedAlbum)
				artist := strings.TrimSpace(in.SeedArtist)
				if album == "" && strings.TrimSpace(in.Query) != "" {
					rows, err := bound.catalogRows()
					if err != nil {
						return nil, "", err
					}
					pick, err := findCatalogMatch(rows, "album", in.Query, artist)
					if err != nil {
						return nil, "", err
					}
					album = pick.Row.Album
					if artist == "" {
						artist = pick.Artist
					}
				}
				if album == "" {
					return nil, "", newToolErr("seed_album", "для radio с seed_type=album нужен seed_album")
				}
				body["seed_album"] = album
				if artist != "" {
					body["seed_artist"] = artist
				}
			default:
				return nil, "", newToolErr("seed_type", "для radio нужен seed_type: track, artist, album или forgotten")
			}
			if p := strings.ToLower(strings.TrimSpace(in.Proximity)); p != "" {
				body["proximity"] = p
			}
			payload, err = bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/radio/start", nil, nil, body)
		case "recommendations":
			rows, rowErr := bound.catalogRows()
			if rowErr != nil {
				return nil, "", rowErr
			}
			res, recErr := bound.mcpSessionForRecommendations(ctx, auth, in, rows)
			if recErr != nil {
				return nil, "", recErr
			}
			payload = res
		case "favorites":
			payload, err = bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/mixes/favorites/play", nil, nil, map[string]any{})
		case "later":
			payload, err = bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/mixes/later/play", nil, nil, map[string]any{})
		default:
			return nil, "", newToolErr("bad_kind", "kind должен быть track, artist, album, playlist, mix, radio, recommendations, favorites или later")
		}
		if err != nil {
			return nil, "", err
		}
		session := asMap(payload)
		sessionID := mapString(session, "session_id")
		if sessionID == "" {
			return nil, "", newToolErr("session_failed", "не удалось создать сессию воспроизведения")
		}
		autoplay := true
		if in.Autoplay != nil {
			autoplay = *in.Autoplay
		}
		outcome, err := bound.enqueueCommandWait(ctx, device.DeviceID, "play_session",
			map[string]any{"session_id": sessionID, "autoplay": autoplay}, mcpWaitSeconds(in.WaitSeconds, 5))
		if err != nil {
			return nil, "", err
		}
		current := asMap(session["current"])
		out := map[string]any{
			"device": deviceJSON(device), "session_id": sessionID,
			"track": current, "session": session, "command": outcome,
		}
		status := mapString(outcome, "status")
		text := fmt.Sprintf("Сессия создана (%s), команда отправлена на «%s», статус: %s.", describeTrack(current), device.Name, status)
		if status == "acked" {
			text = fmt.Sprintf("Играет на «%s»: %s.", device.Name, describeTrack(current))
		}
		return out, text, nil
	})

	type simpleCommandInput struct {
		DeviceID    string `json:"device_id,omitempty" jsonschema:"id устройства из list_devices"`
		WaitSeconds *int   `json:"wait_seconds,omitempty" jsonschema:"сколько секунд ждать подтверждения (0-15)"`
	}
	for _, cmd := range []struct {
		name, desc string
	}{
		{"pause", "Поставить воспроизведение на паузу на выбранном устройстве."},
		{"resume", "Продолжить воспроизведение с сохранённой позиции на выбранном устройстве."},
		{"next_track", "Переключить на следующий трек на выбранном устройстве."},
		{"previous_track", "Переключить на предыдущий трек на выбранном устройстве."},
	} {
		cmdName := cmd.name
		action := cmdName
		if cmdName == "next_track" {
			action = "next"
		} else if cmdName == "previous_track" {
			action = "previous"
		}
		addMCPTool(srv, s, auth, string(db.MCPScopeControl), &mcp.Tool{
			Name:        cmdName,
			Description: cmd.desc,
			Annotations: scopeToolAnnotations(false),
		}, func(ctx context.Context, bound *Server, _ db.MCPAuth, in simpleCommandInput) (any, string, error) {
			return runDeviceCommand(ctx, bound, action, map[string]any{}, strings.TrimSpace(in.DeviceID), in.WaitSeconds)
		})
	}

	type seekInput struct {
		PositionSec float64 `json:"position_sec" jsonschema:"позиция в секундах от начала трека"`
		DeviceID    string  `json:"device_id,omitempty" jsonschema:"id устройства из list_devices"`
		WaitSeconds *int    `json:"wait_seconds,omitempty" jsonschema:"сколько секунд ждать подтверждения (0-15)"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopeControl), &mcp.Tool{
		Name:        "seek",
		Description: "Перемотать текущий трек на выбранном устройстве.",
		Annotations: scopeToolAnnotations(false),
	}, func(ctx context.Context, bound *Server, _ db.MCPAuth, in seekInput) (any, string, error) {
		if in.PositionSec < 0 {
			return nil, "", newToolErr("position_sec", "position_sec не может быть отрицательной")
		}
		return runDeviceCommand(ctx, bound, "seek", map[string]any{"position_sec": in.PositionSec}, strings.TrimSpace(in.DeviceID), in.WaitSeconds)
	})

	type volumeInput struct {
		Level       float64 `json:"level" jsonschema:"громкость от 0 до 1"`
		DeviceID    string  `json:"device_id,omitempty" jsonschema:"id устройства из list_devices"`
		WaitSeconds *int    `json:"wait_seconds,omitempty" jsonschema:"сколько секунд ждать подтверждения (0-15)"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopeControl), &mcp.Tool{
		Name:        "set_volume",
		Description: "Установить громкость на выбранном устройстве (0…1).",
		Annotations: scopeToolAnnotations(false),
	}, func(ctx context.Context, bound *Server, _ db.MCPAuth, in volumeInput) (any, string, error) {
		if in.Level < 0 || in.Level > 1 {
			return nil, "", newToolErr("level", "level должен быть от 0 до 1")
		}
		return runDeviceCommand(ctx, bound, "volume", map[string]any{"level": in.Level}, strings.TrimSpace(in.DeviceID), in.WaitSeconds)
	})
}

// ---- edit tools ----

type mcpCreatePlaylistInput struct {
	Name        string  `json:"name" jsonschema:"название нового плейлиста"`
	Source      string  `json:"source,omitempty" jsonschema:"manual, favorites, later, recommendations, similar или current_queue (по умолчанию manual)"`
	TrackIDs    []int64 `json:"track_ids,omitempty" jsonschema:"треки для source=manual"`
	RuleJSON    string  `json:"rule_json,omitempty" jsonschema:"JSON-правило умного плейлиста (тогда создаётся smart)"`
	TrackID     *int64  `json:"track_id,omitempty" jsonschema:"id трека-семени для source=similar"`
	Artist      string  `json:"artist,omitempty" jsonschema:"артист-семя или фильтр"`
	Album       string  `json:"album,omitempty" jsonschema:"альбом-семя"`
	SeedType    string  `json:"seed_type,omitempty" jsonschema:"track, artist или album для source=similar"`
	SeedTrackID *int64  `json:"seed_track_id,omitempty" jsonschema:"id трека для source=similar/recommendations"`
	SeedArtist  string  `json:"seed_artist,omitempty" jsonschema:"артист для source=recommendations/similar"`
	SeedAlbum   string  `json:"seed_album,omitempty" jsonschema:"альбом для source=recommendations/similar"`
	Limit       *int    `json:"limit,omitempty" jsonschema:"сколько треков взять из источника (1-50)"`
	SessionID   string  `json:"session_id,omitempty" jsonschema:"сессия для source=current_queue (по умолчанию из playback state)"`
}

func (s *Server) registerMCPEditTools(srv *mcp.Server, auth db.MCPAuth) {
	if auth.Admin {
		addMCPTool(srv, s, auth, string(db.MCPScopeEdit), &mcp.Tool{
			Name:        "library_rescan",
			Description: "Запустить обновление библиотеки: скан файлов, эмбеддинги и пересборку рекомендаций/миксов. Возвращает job_id задания.",
			Annotations: &mcp.ToolAnnotations{ReadOnlyHint: false, DestructiveHint: boolPtr(false), OpenWorldHint: boolPtr(false)},
		}, func(ctx context.Context, bound *Server, auth db.MCPAuth, _ mcpEmptyInput) (any, string, error) {
			// Reuse an already pending/running rescan instead of stacking duplicates.
			if existing, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/jobs", nil, url.Values{"limit": {"50"}}, nil); err == nil {
				if m := asMap(existing); m != nil {
					for _, raw := range asList(m["jobs"]) {
						job := asMap(raw)
						if mapString(job, "kind") != "full_rescan" {
							continue
						}
						status := mapString(job, "status")
						if status != "pending" && status != "running" {
							continue
						}
						id := mapInt64(job, "id")
						out := map[string]any{"ok": true, "id": id, "job_id": id, "status": status, "existing": true}
						text := fmt.Sprintf("Обновление библиотеки уже %s: задание #%d.", status, id)
						if status == "running" {
							text = fmt.Sprintf("Обновление библиотеки уже выполняется: задание #%d.", id)
						}
						return out, text, nil
					}
				}
			}
			data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/library/rescan", nil, nil, map[string]any{})
			if err != nil {
				return nil, "", err
			}
			text := "Обновление библиотеки поставлено в очередь."
			if m := asMap(data); m != nil {
				id := mapInt64(m, "job_id")
				if id == 0 {
					id = mapInt64(m, "id")
				}
				if id > 0 {
					text = fmt.Sprintf("Обновление библиотеки поставлено в очередь: задание #%d.", id)
				}
			}
			return data, text, nil
		})
	}
	addMCPTool(srv, s, auth, string(db.MCPScopeEdit), &mcp.Tool{
		Name:        "create_playlist",
		Description: "Создать плейлист: пустой/из track_ids, из избранного, «потом», рекомендаций, похожих или текущей очереди; также умеет умный плейлист по rule_json.",
		Annotations: scopeToolAnnotations(false),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in mcpCreatePlaylistInput) (any, string, error) {
		name := strings.TrimSpace(in.Name)
		if name == "" {
			return nil, "", newToolErr("name_required", "укажи имя плейлиста")
		}
		if strings.TrimSpace(in.RuleJSON) != "" {
			data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists", nil, nil, map[string]any{
				"name": name, "type": "smart", "kind": "user", "rule_json": in.RuleJSON,
			})
			if err != nil {
				return nil, "", err
			}
			return data, "Умный плейлист создан.", nil
		}
		source := strings.ToLower(strings.TrimSpace(in.Source))
		if source == "" {
			source = "manual"
		}
		switch source {
		case "favorites":
			data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists/from-favorites", nil, nil, map[string]any{"name": name})
			if err != nil {
				return nil, "", err
			}
			return data, "Плейлист создан из избранного.", nil
		case "later":
			data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists/from-later", nil, nil, map[string]any{"name": name})
			if err != nil {
				return nil, "", err
			}
			return data, "Плейлист создан из «потом».", nil
		case "manual":
			created, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists", nil, nil, map[string]any{
				"name": name, "type": "manual", "kind": "user",
			})
			if err != nil {
				return nil, "", err
			}
			pl := asMap(created)
			id := mapInt64(pl, "id")
			if len(in.TrackIDs) > 0 && id != 0 {
				if _, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists/{id}/tracks",
					map[string]string{"id": strconv.FormatInt(id, 10)}, nil, map[string]any{"track_ids": in.TrackIDs}); err != nil {
					return nil, "", err
				}
				if full, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/playlists/{id}",
					map[string]string{"id": strconv.FormatInt(id, 10)}, nil, nil); err == nil {
					return full, fmt.Sprintf("Плейлист «%s» создан (%d треков).", name, len(in.TrackIDs)), nil
				}
			}
			return created, fmt.Sprintf("Плейлист «%s» создан.", name), nil
		case "current_queue":
			sessionID := strings.TrimSpace(in.SessionID)
			if sessionID == "" {
				if st, ok, err := bound.Store.LoadPlaybackState(); err == nil && ok {
					sessionID = st.SessionID
				}
			}
			if sessionID == "" {
				return nil, "", newToolErr("no_session", "нет активной сессии: сначала включи музыку или укажи session_id")
			}
			created, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists", nil, nil, map[string]any{
				"name": name, "type": "manual", "kind": "user",
			})
			if err != nil {
				return nil, "", err
			}
			pl := asMap(created)
			id := mapInt64(pl, "id")
			data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists/{id}/from-queue",
				map[string]string{"id": strconv.FormatInt(id, 10)}, nil, map[string]any{"session_id": sessionID})
			if err != nil {
				return nil, "", err
			}
			return data, "Плейлист создан из текущей очереди.", nil
		case "recommendations", "similar":
			rows, err := bound.catalogRows()
			if err != nil {
				return nil, "", err
			}
			limit := 20
			if in.Limit != nil && *in.Limit > 0 && *in.Limit <= 50 {
				limit = *in.Limit
			}
			var ids []int64
			if source == "recommendations" {
				seedType := strings.ToLower(strings.TrimSpace(in.SeedType))
				if seedType == "" {
					seedType = "favorites"
				}
				q := url.Values{}
				if seedType != "favorites" {
					q.Set("type", seedType)
					q.Set("limit", strconv.Itoa(limit))
					switch seedType {
					case "track":
						id := int64(0)
						if in.SeedTrackID != nil {
							id = *in.SeedTrackID
						} else if in.TrackID != nil {
							id = *in.TrackID
						}
						if id == 0 {
							return nil, "", newToolErr("seed_track_id", "нужен seed_track_id")
						}
						q.Set("track_id", strconv.FormatInt(id, 10))
					case "artist":
						if strings.TrimSpace(in.SeedArtist) == "" {
							return nil, "", newToolErr("seed_artist", "нужен seed_artist")
						}
						q.Set("artist", strings.TrimSpace(in.SeedArtist))
					case "album":
						if strings.TrimSpace(in.SeedAlbum) == "" {
							return nil, "", newToolErr("seed_album", "нужен seed_album")
						}
						q.Set("album", strings.TrimSpace(in.SeedAlbum))
						if strings.TrimSpace(in.SeedArtist) != "" {
							q.Set("artist", strings.TrimSpace(in.SeedArtist))
						}
					default:
						return nil, "", newToolErr("bad_seed_type", "seed_type должен быть favorites, track, artist или album")
					}
				}
				var rec any
				if seedType == "favorites" {
					rec, err = bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/recommend/favorites", nil, nil, nil)
				} else {
					rec, err = bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/recommend/seed", nil, q, nil)
				}
				if err != nil {
					return nil, "", err
				}
				ids = extractTrackIDs(rec)
			} else {
				seedType := strings.ToLower(strings.TrimSpace(in.SeedType))
				if seedType == "" {
					seedType = "track"
				}
				q := url.Values{"type": {seedType}, "limit": {strconv.Itoa(limit)}}
				switch seedType {
				case "track":
					id := int64(0)
					if in.SeedTrackID != nil {
						id = *in.SeedTrackID
					} else if in.TrackID != nil {
						id = *in.TrackID
					}
					if id == 0 && strings.TrimSpace(in.Artist) != "" {
						pick, e := findCatalogMatch(rows, "track", in.Artist, "")
						if e != nil {
							return nil, "", e
						}
						id = pick.Row.ID
					}
					if id == 0 {
						return nil, "", newToolErr("seed_track_id", "для similar нужен track_id или seed_track_id")
					}
					q.Set("track_id", strconv.FormatInt(id, 10))
				case "artist":
					artist := strings.TrimSpace(in.SeedArtist)
					if artist == "" {
						artist = strings.TrimSpace(in.Artist)
					}
					if artist == "" {
						return nil, "", newToolErr("seed_artist", "для similar нужен artist")
					}
					q.Set("artist", artist)
				case "album":
					album := strings.TrimSpace(in.SeedAlbum)
					if album == "" {
						album = strings.TrimSpace(in.Album)
					}
					if album == "" {
						return nil, "", newToolErr("seed_album", "для similar нужен album")
					}
					q.Set("album", album)
					if a := strings.TrimSpace(in.SeedArtist); a != "" {
						q.Set("artist", a)
					} else if a := strings.TrimSpace(in.Artist); a != "" {
						q.Set("artist", a)
					}
				default:
					return nil, "", newToolErr("seed_type", "seed_type должен быть track, artist или album")
				}
				rec, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/recommend/seed", nil, q, nil)
				if err != nil {
					return nil, "", err
				}
				ids = extractTrackIDs(rec)
			}
			if len(ids) == 0 {
				return nil, "", newToolErr("empty", "источник не дал треков")
			}
			created, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists", nil, nil, map[string]any{
				"name": name, "type": "manual", "kind": "user",
			})
			if err != nil {
				return nil, "", err
			}
			pl := asMap(created)
			id := mapInt64(pl, "id")
			if _, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists/{id}/tracks",
				map[string]string{"id": strconv.FormatInt(id, 10)}, nil, map[string]any{"track_ids": ids}); err != nil {
				return nil, "", err
			}
			full, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/playlists/{id}",
				map[string]string{"id": strconv.FormatInt(id, 10)}, nil, nil)
			if err != nil {
				return nil, "", err
			}
			return full, fmt.Sprintf("Плейлист «%s» создан из %s (%d треков).", name, source, len(ids)), nil
		default:
			return nil, "", newToolErr("bad_source", "source должен быть manual, favorites, later, recommendations, similar или current_queue")
		}
	})

	type playlistAddInput struct {
		PlaylistID int64   `json:"playlist_id" jsonschema:"id плейлиста"`
		TrackIDs   []int64 `json:"track_ids" jsonschema:"id треков для добавления"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopeEdit), &mcp.Tool{
		Name:        "add_to_playlist",
		Description: "Добавить треки в плейлист.",
		Annotations: scopeToolAnnotations(false),
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in playlistAddInput) (any, string, error) {
		if in.PlaylistID <= 0 || len(in.TrackIDs) == 0 {
			return nil, "", newToolErr("bad_arguments", "нужны playlist_id и track_ids")
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/playlists/{id}/tracks",
			map[string]string{"id": strconv.FormatInt(in.PlaylistID, 10)}, nil, map[string]any{"track_ids": in.TrackIDs})
		if err != nil {
			return nil, "", err
		}
		return data, "Треки добавлены в плейлист.", nil
	})

	type playlistRemoveInput struct {
		PlaylistID int64    `json:"playlist_id" jsonschema:"id плейлиста"`
		ItemIDs    []string `json:"item_ids" jsonschema:"item_id пунктов плейлиста"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopeEdit), &mcp.Tool{
		Name:        "remove_from_playlist",
		Description: "Убрать пункты из плейлиста по item_ids.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: false, DestructiveHint: boolPtr(true), OpenWorldHint: boolPtr(false)},
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in playlistRemoveInput) (any, string, error) {
		if in.PlaylistID <= 0 || len(in.ItemIDs) == 0 {
			return nil, "", newToolErr("bad_arguments", "нужны playlist_id и item_ids")
		}
		removed := []string{}
		for _, itemID := range in.ItemIDs {
			if strings.TrimSpace(itemID) == "" {
				continue
			}
			if _, err := bound.mcpInvoke(ctx, auth, http.MethodDelete, "/api/playlists/{id}/tracks/{item_id}",
				map[string]string{"id": strconv.FormatInt(in.PlaylistID, 10), "item_id": itemID}, nil, nil); err != nil {
				return nil, "", err
			}
			removed = append(removed, itemID)
		}
		return map[string]any{"ok": true, "removed": removed}, fmt.Sprintf("Убрано пунктов: %d.", len(removed)), nil
	})

	type favoriteInput struct {
		Type    string `json:"type" jsonschema:"track, artist или album"`
		TrackID *int64 `json:"track_id,omitempty" jsonschema:"id трека для type=track"`
		Artist  string `json:"artist,omitempty" jsonschema:"артист для type=artist/album"`
		Album   string `json:"album,omitempty" jsonschema:"альбом для type=album"`
	}
	for _, fav := range []struct {
		name, desc, method string
		destructive        bool
	}{
		{"add_favorite", "Добавить трек, артиста или альбом в избранное.", http.MethodPost, false},
		{"remove_favorite", "Убрать трек, артиста или альбом из избранного.", http.MethodDelete, true},
	} {
		method := fav.method
		addMCPTool(srv, s, auth, string(db.MCPScopeEdit), &mcp.Tool{
			Name:        fav.name,
			Description: fav.desc,
			Annotations: &mcp.ToolAnnotations{ReadOnlyHint: false, DestructiveHint: boolPtr(fav.destructive), OpenWorldHint: boolPtr(false)},
		}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in favoriteInput) (any, string, error) {
			typ := strings.ToLower(strings.TrimSpace(in.Type))
			if typ == "" {
				typ = "track"
			}
			body := map[string]any{"type": typ}
			if in.TrackID != nil {
				body["track_id"] = *in.TrackID
			}
			if strings.TrimSpace(in.Artist) != "" {
				body["artist"] = strings.TrimSpace(in.Artist)
			}
			if strings.TrimSpace(in.Album) != "" {
				body["album"] = strings.TrimSpace(in.Album)
			}
			data, err := bound.mcpInvoke(ctx, auth, method, "/api/favorites", nil, nil, body)
			if err != nil {
				return nil, "", err
			}
			return data, "Избранное обновлено.", nil
		})
	}

	type laterInput struct {
		TrackID int64 `json:"track_id" jsonschema:"id трека"`
	}
	for _, later := range []struct {
		name, desc, method string
		destructive        bool
	}{
		{"add_to_later", "Добавить трек в «потом».", http.MethodPost, false},
		{"remove_from_later", "Убрать трек из «потом».", http.MethodDelete, true},
	} {
		method := later.method
		addMCPTool(srv, s, auth, string(db.MCPScopeEdit), &mcp.Tool{
			Name:        later.name,
			Description: later.desc,
			Annotations: &mcp.ToolAnnotations{ReadOnlyHint: false, DestructiveHint: boolPtr(later.destructive), OpenWorldHint: boolPtr(false)},
		}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in laterInput) (any, string, error) {
			if in.TrackID <= 0 {
				return nil, "", newToolErr("track_id", "нужен track_id")
			}
			data, err := bound.mcpInvoke(ctx, auth, method, "/api/later", nil, nil, map[string]any{"track_id": in.TrackID})
			if err != nil {
				return nil, "", err
			}
			return data, "«Потом» обновлено.", nil
		})
	}
}

// ---- Plugin tools (generic plugin v1 API) ----

func (s *Server) registerMCPPluginTools(srv *mcp.Server, auth db.MCPAuth) {
	writePlugin := &mcp.ToolAnnotations{ReadOnlyHint: false, DestructiveHint: boolPtr(false), OpenWorldHint: boolPtr(true)}
	readPlugin := &mcp.ToolAnnotations{ReadOnlyHint: true, OpenWorldHint: boolPtr(true)}

	addMCPTool(srv, s, auth, string(db.MCPScopePlugins), &mcp.Tool{
		Name:        "plugins_list",
		Description: "Установленные плагины musik (например, плагин Яндекс Музыки), их возможности и отклонённые манифесты.",
		Annotations: readPlugin,
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, _ mcpEmptyInput) (any, string, error) {
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/plugins", nil, nil, nil)
		if err != nil {
			return nil, "", err
		}
		text := "Список плагинов получен."
		if m := asMap(data); m != nil {
			text = fmt.Sprintf("Плагинов: %d.", mapInt64(m, "count"))
		}
		return data, text, nil
	})

	type pluginSearchInput struct {
		PluginID string `json:"plugin_id" jsonschema:"id плагина из plugins_list"`
		Query    string `json:"query" jsonschema:"поисковый запрос"`
		Limit    *int   `json:"limit,omitempty" jsonschema:"сколько результатов (1-20, по умолчанию 8)"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopePlugins), &mcp.Tool{
		Name:        "plugin_search",
		Description: "Поиск через плагин (например, поиск треков в плагине Яндекс Музыки).",
		Annotations: readPlugin,
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in pluginSearchInput) (any, string, error) {
		id := strings.TrimSpace(in.PluginID)
		if id == "" {
			return nil, "", newToolErr("plugin_id", "укажи plugin_id")
		}
		body := map[string]any{"query": in.Query}
		if in.Limit != nil {
			body["limit"] = *in.Limit
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/plugins/{id}/search",
			map[string]string{"id": id}, nil, body)
		if err != nil {
			return nil, "", err
		}
		return data, "Поиск через плагин выполнен.", nil
	})

	type pluginImportInput struct {
		PluginID string `json:"plugin_id" jsonschema:"id плагина из plugins_list"`
		URL      string `json:"url" jsonschema:"url результата поиска либо прямой url для импорта"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopePlugins), &mcp.Tool{
		Name:        "plugin_import",
		Description: "Импортировать трек или архив в библиотеку через плагин. После успеха запускается пересканирование библиотеки.",
		Annotations: writePlugin,
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in pluginImportInput) (any, string, error) {
		id := strings.TrimSpace(in.PluginID)
		if id == "" {
			return nil, "", newToolErr("plugin_id", "укажи plugin_id")
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/plugins/{id}/import",
			map[string]string{"id": id}, nil, map[string]any{"url": in.URL})
		if err != nil {
			return nil, "", err
		}
		return data, "Импорт поставлен в очередь плагина.", nil
	})

	type pluginIDInput struct {
		PluginID string `json:"plugin_id" jsonschema:"id плагина из plugins_list"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopePlugins), &mcp.Tool{
		Name:        "plugin_auth_status",
		Description: "Статус входа в аккаунт плагина (например, Яндекс Музыки).",
		Annotations: readPlugin,
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in pluginIDInput) (any, string, error) {
		id := strings.TrimSpace(in.PluginID)
		if id == "" {
			return nil, "", newToolErr("plugin_id", "укажи plugin_id")
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/plugins/{id}/auth", map[string]string{"id": id}, nil, nil)
		if err != nil {
			return nil, "", err
		}
		return data, "Статус входа плагина получен.", nil
	})

	addMCPTool(srv, s, auth, string(db.MCPScopePlugins), &mcp.Tool{
		Name:        "plugin_auth_start",
		Description: "Начать вход в плагин по коду устройства. Вернёт handle, user_code и verification_url; затем вызови plugin_auth_poll.",
		Annotations: writePlugin,
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in pluginIDInput) (any, string, error) {
		id := strings.TrimSpace(in.PluginID)
		if id == "" {
			return nil, "", newToolErr("plugin_id", "укажи plugin_id")
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/plugins/{id}/auth/start", map[string]string{"id": id}, nil, map[string]any{})
		if err != nil {
			return nil, "", err
		}
		text := "Открой ссылку из ответа и введи код, затем вызови plugin_auth_poll с handle."
		if m := asMap(data); m != nil {
			text = fmt.Sprintf("Открой %s, введи код %s, затем вызови plugin_auth_poll с handle %s.",
				mapString(m, "verification_url"), mapString(m, "user_code"), mapString(m, "handle"))
		}
		return data, text, nil
	})

	type pluginAuthPollInput struct {
		PluginID string `json:"plugin_id" jsonschema:"id плагина"`
		Handle   string `json:"handle" jsonschema:"handle из plugin_auth_start"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopePlugins), &mcp.Tool{
		Name:        "plugin_auth_poll",
		Description: "Проверить подтверждение входа в плагин по handle из plugin_auth_start.",
		Annotations: writePlugin,
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in pluginAuthPollInput) (any, string, error) {
		id := strings.TrimSpace(in.PluginID)
		if id == "" || strings.TrimSpace(in.Handle) == "" {
			return nil, "", newToolErr("bad_arguments", "нужны plugin_id и handle")
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/plugins/{id}/auth/poll",
			map[string]string{"id": id}, nil, map[string]any{"handle": in.Handle})
		if err != nil {
			return nil, "", err
		}
		text := "Вход в плагин подтверждён."
		if m := asMap(data); m != nil && mapString(m, "status") == "pending" {
			text = "Вход ещё не подтверждён."
		}
		return data, text, nil
	})

	type pluginJobsInput struct {
		Status string `json:"status,omitempty" jsonschema:"pending, running, done, error или cancelled"`
		Limit  *int   `json:"limit,omitempty" jsonschema:"сколько последних заданий (по умолчанию 50)"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopePlugins), &mcp.Tool{
		Name:        "plugin_jobs",
		Description: "Последние задания плагинов (импорт, поиск) и их прогресс.",
		Annotations: readPlugin,
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in pluginJobsInput) (any, string, error) {
		q := url.Values{}
		if strings.TrimSpace(in.Status) != "" {
			q.Set("status", strings.TrimSpace(in.Status))
		}
		if in.Limit != nil {
			q.Set("limit", strconv.Itoa(*in.Limit))
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/plugin-jobs", nil, q, nil)
		if err != nil {
			return nil, "", err
		}
		return data, "Задания плагинов получены.", nil
	})

	type pluginJobInput struct {
		ID int64 `json:"id" jsonschema:"id задания плагина"`
	}
	addMCPTool(srv, s, auth, string(db.MCPScopePlugins), &mcp.Tool{
		Name:        "plugin_job",
		Description: "Статус, прогресс и результат одного задания плагина.",
		Annotations: readPlugin,
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in pluginJobInput) (any, string, error) {
		if in.ID <= 0 {
			return nil, "", newToolErr("id", "нужен id задания")
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodGet, "/api/plugin-jobs/{id}",
			map[string]string{"id": strconv.FormatInt(in.ID, 10)}, nil, nil)
		if err != nil {
			return nil, "", err
		}
		return data, "Задание плагина получено.", nil
	})

	addMCPTool(srv, s, auth, string(db.MCPScopePlugins), &mcp.Tool{
		Name:        "plugin_job_cancel",
		Description: "Отменить ожидающее или выполняющееся задание плагина.",
		Annotations: &mcp.ToolAnnotations{ReadOnlyHint: false, DestructiveHint: boolPtr(true), OpenWorldHint: boolPtr(true)},
	}, func(ctx context.Context, bound *Server, auth db.MCPAuth, in pluginJobInput) (any, string, error) {
		if in.ID <= 0 {
			return nil, "", newToolErr("id", "нужен id задания")
		}
		data, err := bound.mcpInvoke(ctx, auth, http.MethodPost, "/api/plugin-jobs/{id}/cancel",
			map[string]string{"id": strconv.FormatInt(in.ID, 10)}, nil, map[string]any{})
		if err != nil {
			return nil, "", err
		}
		return data, "Задание плагина отменено.", nil
	})
}

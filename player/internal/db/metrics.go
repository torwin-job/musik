package db

import (
	"database/sql"
	"fmt"
	"math"
	"sort"
	"strconv"
	"time"
)

const (
	BaselineMinimumDays        = 14
	BaselineMinimumImpressions = 300
	MetricMinimumSample        = 30
)

type Interval struct {
	Low  float64 `json:"low"`
	High float64 `json:"high"`
}

type MetricSlice struct {
	Dimension       string   `json:"dimension"`
	Value           string   `json:"value"`
	Impressions     int      `json:"impressions"`
	Played          int      `json:"played"`
	Finished        int      `json:"finished"`
	Partial         int      `json:"partial"`
	EarlySkips      int      `json:"early_skips"`
	Likes           int      `json:"likes"`
	Superseded      int      `json:"superseded"`
	Abandoned       int      `json:"abandoned"`
	UniqueArtists   int      `json:"unique_artists"`
	FinishRate      float64  `json:"finish_rate"`
	EarlySkipRate   float64  `json:"early_skip_rate"`
	LikesPer100     float64  `json:"likes_per_100_played"`
	ArtistDiversity float64  `json:"artist_diversity"`
	FinishInterval  Interval `json:"finish_interval_95"`
	SkipInterval    Interval `json:"early_skip_interval_95"`
	LikeInterval    Interval `json:"like_interval_95"`
	Sufficient      bool     `json:"sufficient_sample"`
}

type BaselineStatus struct {
	Ready               bool   `json:"ready"`
	StartedAt           string `json:"started_at,omitempty"`
	ObservedDays        int    `json:"observed_days"`
	EligibleImpressions int    `json:"eligible_algorithmic_impressions"`
	MinimumDays         int    `json:"minimum_days"`
	MinimumImpressions  int    `json:"minimum_impressions"`
}

type Metrics struct {
	WindowDays int            `json:"window_days"`
	Baseline   BaselineStatus `json:"baseline"`
	Overall    MetricSlice    `json:"overall"`
	Breakdowns []MetricSlice  `json:"breakdowns"`

	// Stable compatibility fields for existing dashboard clients.
	Listens7d       int     `json:"listens_7d"`
	Skips7d         int     `json:"skips_7d"`
	SkipRate7d      float64 `json:"skip_rate_7d"`
	Completes7d     int     `json:"completes_7d"`
	ExploreShown    int     `json:"explore_shown"`
	ExploitShown    int     `json:"exploit_shown"`
	ExploreSkips    int     `json:"explore_early_skips"`
	ExploitSkips    int     `json:"exploit_early_skips"`
	ExploreComplete int     `json:"explore_completes"`
	ExploitComplete int     `json:"exploit_completes"`
	ExploreSkipRate float64 `json:"explore_skip_rate"`
	ExploitSkipRate float64 `json:"exploit_skip_rate"`
	ExploreCompRate float64 `json:"explore_complete_rate"`
	ExploitCompRate float64 `json:"exploit_complete_rate"`
	UniqueArtists7d int     `json:"unique_artists_7d"`

	// Listening is the human week: time, finish share, and what was played.
	// Recommendation breakdowns stay on this struct for the service endpoint.
	Listening WeeklyListening `json:"listening"`
}

// WeeklyListening is counted from listening_history, not from recommendation impressions.
type WeeklyListening struct {
	ListenedSec int           `json:"listened_sec"`
	Plays       int           `json:"plays"`
	Finishes    int           `json:"finishes"`
	FinishRate  float64       `json:"finish_rate"`
	TopTracks   []ListenHit   `json:"top_tracks"`
	TopArtists  []ArtistCount `json:"top_artists"`
}

// ListenHit is one track in a listening top.
type ListenHit struct {
	TrackID int64  `json:"track_id"`
	Title   string `json:"title"`
	Artist  string `json:"artist"`
	Plays   int    `json:"plays"`
}

// OnThisDay is what this profile started on the same calendar day in earlier years.
type OnThisDay struct {
	Month  int         `json:"month"`
	Day    int         `json:"day"`
	Tracks []ListenHit `json:"tracks"`
}

// ListenDuration is listened_sec split into a clock: whole days, then the
// remainder as hours, minutes and seconds. It is not a count of calendar days.
type ListenDuration struct {
	Days    int `json:"days"`
	Hours   int `json:"hours"`
	Minutes int `json:"minutes"`
	Seconds int `json:"seconds"`
}

// DaypartListen is listened time in one part of the day.
// Daypart is morning, afternoon, evening, night, or unknown when the row
// was stored without one.
type DaypartListen struct {
	Daypart     string `json:"daypart"`
	ListenedSec int    `json:"listened_sec"`
}

// WeekdayListen is listened time for one weekday.
// Weekday matches listening_history: 0 is Monday, 6 is Sunday.
type WeekdayListen struct {
	Weekday     int `json:"weekday"`
	ListenedSec int `json:"listened_sec"`
}

// BusiestDay is the UTC calendar date with the most listened seconds.
type BusiestDay struct {
	Date        string `json:"date"`
	ListenedSec int    `json:"listened_sec"`
}

// TimeHit is a track ranked by listened seconds, not by how often it started.
type TimeHit struct {
	TrackID     int64  `json:"track_id"`
	Title       string `json:"title"`
	Artist      string `json:"artist"`
	ListenedSec int    `json:"listened_sec"`
}

// GenreListen is one genre ranked by how often its tracks were started.
type GenreListen struct {
	Genre string `json:"genre"`
	Plays int    `json:"plays"`
}

// MonthListen is listened time in one calendar month. Month is 1–12, UTC.
// The track fields are the song started most often in that month.
type MonthListen struct {
	Month       int    `json:"month"`
	ListenedSec int    `json:"listened_sec"`
	TrackID     int64  `json:"track_id,omitempty"`
	Title       string `json:"title,omitempty"`
	Artist      string `json:"artist,omitempty"`
	Plays       int    `json:"plays,omitempty"`
}

// TastePole is the top artist and genre in one slice of the window.
type TastePole struct {
	Month   int    `json:"month,omitempty"`
	Label   string `json:"label,omitempty"`
	Artist  string `json:"artist,omitempty"`
	Genre   string `json:"genre,omitempty"`
	TrackID int64  `json:"track_id,omitempty"`
	Title   string `json:"title,omitempty"`
	Plays   int    `json:"plays,omitempty"`
}

// TasteShift is how the top artist and genre moved from the start of the
// window to the end. Year uses calendar months; month uses the first and
// second halves.
type TasteShift struct {
	From TastePole `json:"from"`
	To   TastePole `json:"to"`
	Held bool      `json:"held,omitempty"`
}

// RareListen is an artist played in the window who has the smallest catalog,
// other than the artist who was started the most.
type RareListen struct {
	Artist        string `json:"artist"`
	Plays         int    `json:"plays"`
	CatalogTracks int    `json:"catalog_tracks"`
	TrackID       int64  `json:"track_id,omitempty"`
	Title         string `json:"title,omitempty"`
}

// PeriodListening is one closed calendar window of listening_history.
type PeriodListening struct {
	WeeklyListening
	Skips           int             `json:"skips"`
	Duration        ListenDuration  `json:"duration"`
	ActiveDays      int             `json:"active_days"`
	DistinctTracks  int             `json:"distinct_tracks"`
	DistinctArtists int             `json:"distinct_artists"`
	TopByTime       []TimeHit       `json:"top_by_time"`
	TopGenres       []GenreListen   `json:"top_genres"`
	Dayparts        []DaypartListen `json:"dayparts"`
	Weekdays        []WeekdayListen `json:"weekdays"`
	BusiestDay      *BusiestDay     `json:"busiest_day,omitempty"`
	// Opener is the first track started in the window.
	Opener *ListenHit `json:"opener,omitempty"`
	// Rare is a played artist with few tracks in the library.
	Rare *RareListen `json:"rare,omitempty"`
	// Discoveries are artists whose first start falls inside the window.
	Discoveries []ListenHit `json:"discoveries"`
	// Playlist is the window ranked by starts, capped at 50. Filled for the
	// month and the year, not for the rolling week.
	Playlist []ListenHit `json:"playlist,omitempty"`
	// Months is listened time by calendar month. Filled for the year only.
	Months []MonthListen `json:"months,omitempty"`
	// Taste is how the top artist and genre moved across the window.
	Taste *TasteShift `json:"taste,omitempty"`
}

// MonthInMusic is the current calendar month in UTC.
type MonthInMusic struct {
	Year  int `json:"year"`
	Month int `json:"month"`
	PeriodListening
}

// YearInMusic is the current calendar year in UTC.
type YearInMusic struct {
	Year int `json:"year"`
	PeriodListening
}

// ListeningMemory is the human history next to the weekly screen:
// this calendar day in past years, the current month, and the year so far.
type ListeningMemory struct {
	OnThisDay OnThisDay    `json:"on_this_day"`
	Month     MonthInMusic `json:"month"`
	Year      YearInMusic  `json:"year"`
}

func (s *Store) WeeklyMetrics() (Metrics, error) {
	metrics, err := s.OutcomeMetrics(7)
	if err != nil {
		return metrics, err
	}
	metrics.Listening, err = s.weeklyListening(7)
	return metrics, err
}

// ListeningMemory reads on-this-day, the current month and the current year
// from listening_history. now selects the calendar day; pass UTC to match
// stored timestamps. Month and year boundaries are UTC, the same clock that
// writes ts and daypart.
func (s *Store) ListeningMemory(now time.Time) (ListeningMemory, error) {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	now = now.UTC()
	var mem ListeningMemory
	mem.OnThisDay.Month = int(now.Month())
	mem.OnThisDay.Day = now.Day()
	mem.OnThisDay.Tracks = []ListenHit{}
	mem.Month.Year = now.Year()
	mem.Month.Month = int(now.Month())
	mem.Year.Year = now.Year()
	var err error
	mem.OnThisDay.Tracks, err = s.onThisDay(now)
	if err != nil {
		return mem, err
	}
	if mem.OnThisDay.Tracks == nil {
		mem.OnThisDay.Tracks = []ListenHit{}
	}
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	yearStart := time.Date(now.Year(), time.January, 1, 0, 0, 0, 0, time.UTC)
	mem.Month.PeriodListening, err = s.listeningBetween(
		monthStart.Format(time.RFC3339), monthStart.AddDate(0, 1, 0).Format(time.RFC3339), 5,
	)
	if err != nil {
		return mem, err
	}
	yearEnd := yearStart.AddDate(1, 0, 0)
	mem.Year.PeriodListening, err = s.listeningBetween(
		yearStart.Format(time.RFC3339), yearEnd.Format(time.RFC3339), 5,
	)
	if err != nil {
		return mem, err
	}
	mem.Month.Playlist, err = s.rankedStarts(
		monthStart.Format(time.RFC3339), monthStart.AddDate(0, 1, 0).Format(time.RFC3339), 50,
	)
	if err != nil {
		return mem, err
	}
	mem.Year.Playlist, err = s.rankedStarts(
		yearStart.Format(time.RFC3339), yearEnd.Format(time.RFC3339), 50,
	)
	if err != nil {
		return mem, err
	}
	mem.Year.Months, err = s.listenMonths(yearStart.Format(time.RFC3339), yearEnd.Format(time.RFC3339))
	if err != nil {
		return mem, err
	}
	mem.Month.Rare, mem.Month.Discoveries, err = s.periodFinds(
		monthStart.Format(time.RFC3339), monthStart.AddDate(0, 1, 0).Format(time.RFC3339), topArtist(mem.Month.TopArtists),
	)
	if err != nil {
		return mem, err
	}
	mem.Year.Rare, mem.Year.Discoveries, err = s.periodFinds(
		yearStart.Format(time.RFC3339), yearEnd.Format(time.RFC3339), topArtist(mem.Year.TopArtists),
	)
	if err != nil {
		return mem, err
	}
	mem.Month.Taste, err = s.tasteShift(
		monthStart.Format(time.RFC3339), monthStart.AddDate(0, 1, 0).Format(time.RFC3339), false,
	)
	if err != nil {
		return mem, err
	}
	mem.Year.Taste, err = s.tasteShift(yearStart.Format(time.RFC3339), yearEnd.Format(time.RFC3339), true)
	return mem, err
}

func topArtist(artists []ArtistCount) string {
	if len(artists) == 0 {
		return ""
	}
	return artists[0].Artist
}

func (s *Store) onThisDay(now time.Time) ([]ListenHit, error) {
	monthDay := fmt.Sprintf("%02d-%02d", int(now.Month()), now.Day())
	hits, err := QueryAll(s.DB, func(rows *sql.Rows, hit *ListenHit) error {
		return rows.Scan(&hit.TrackID, &hit.Title, &hit.Artist, &hit.Plays)
	}, `
SELECT h.track_id, COALESCE(t.title,''), COALESCE(t.artist,''), COUNT(*)
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE h.profile_id = ? AND h.action = 'track_start'
  AND `+s.Dialect.MonthDayUTC("h.ts")+` = ?
  AND `+s.Dialect.YearUTC("h.ts")+` < ?
GROUP BY h.track_id, t.title, t.artist
ORDER BY COUNT(*) DESC, h.track_id
LIMIT 12`, s.ProfileID, monthDay, strconv.Itoa(now.Year()))
	if hits == nil {
		hits = []ListenHit{}
	}
	return hits, err
}

func (s *Store) weeklyListening(days int) (WeeklyListening, error) {
	if days < 1 {
		days = 7
	}
	cutoff := time.Now().UTC().AddDate(0, 0, -days).Format("2006-01-02T15:04:05")
	return s.listeningSince(cutoff, 8)
}

func (s *Store) listeningSince(cutoff string, limit int) (WeeklyListening, error) {
	period, err := s.listeningBetween(cutoff, "", limit)
	return period.WeeklyListening, err
}

// listeningBetween sums one profile's history in [start, end). An empty end
// leaves the window open, which is the rolling week. Time comes from track_end
// and skip; a start with no close adds a play and an active day, not seconds.
func (s *Store) listeningBetween(start, end string, limit int) (PeriodListening, error) {
	var out PeriodListening
	out.TopTracks = []ListenHit{}
	out.TopArtists = []ArtistCount{}
	out.TopByTime = []TimeHit{}
	out.TopGenres = []GenreListen{}
	out.Dayparts = []DaypartListen{}
	out.Weekdays = make([]WeekdayListen, 7)
	for i := range out.Weekdays {
		out.Weekdays[i].Weekday = i
	}
	if limit < 1 {
		limit = 8
	}
	where, args := listenWindow(s.ProfileID, start, end)
	day := s.Dialect.DateUTC("h.ts")
	var listened float64
	err := s.DB.QueryRow(`
SELECT COALESCE(SUM(CASE WHEN h.action IN ('track_end','skip') THEN h.listened_sec END), 0),
       COUNT(CASE WHEN h.action = 'track_start' THEN 1 END),
       COUNT(CASE WHEN h.action = 'track_end' AND (
         h.reason = 'completed' OR (h.duration_sec > 0 AND h.listened_sec >= h.duration_sec * 0.8)
       ) THEN 1 END),
       COUNT(CASE WHEN h.action = 'skip' THEN 1 END),
       COUNT(DISTINCT CASE WHEN h.action = 'track_start' THEN h.track_id END),
       COUNT(DISTINCT CASE WHEN h.action = 'track_start' THEN `+day+` END)
FROM listening_history h
WHERE `+where, args...).Scan(
		&listened, &out.Plays, &out.Finishes, &out.Skips, &out.DistinctTracks, &out.ActiveDays,
	)
	if err != nil {
		return out, err
	}
	out.ListenedSec = roundSec(listened)
	out.Duration = splitListened(out.ListenedSec)
	if out.Plays > 0 {
		out.FinishRate = float64(out.Finishes) / float64(out.Plays)
	}
	err = s.DB.QueryRow(`
SELECT COUNT(DISTINCT COALESCE(NULLIF(t.artist,''), '—'))
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action = 'track_start'`, args...).Scan(&out.DistinctArtists)
	if err != nil {
		return out, err
	}
	limitArgs := append(append([]any{}, args...), limit)
	out.TopTracks, err = QueryAll(s.DB, func(rows *sql.Rows, hit *ListenHit) error {
		return rows.Scan(&hit.TrackID, &hit.Title, &hit.Artist, &hit.Plays)
	}, `
SELECT h.track_id, COALESCE(t.title,''), COALESCE(t.artist,''), COUNT(*)
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action = 'track_start'
GROUP BY h.track_id, t.title, t.artist
ORDER BY COUNT(*) DESC, h.track_id
LIMIT ?`, limitArgs...)
	if err != nil {
		return out, err
	}
	if out.TopTracks == nil {
		out.TopTracks = []ListenHit{}
	}
	out.TopArtists, err = QueryAll(s.DB, func(rows *sql.Rows, artist *ArtistCount) error {
		return rows.Scan(&artist.Artist, &artist.Count)
	}, `
SELECT COALESCE(NULLIF(t.artist,''), '—'), COUNT(*)
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action = 'track_start'
GROUP BY 1
ORDER BY COUNT(*) DESC, 1
LIMIT ?`, limitArgs...)
	if err != nil {
		return out, err
	}
	if out.TopArtists == nil {
		out.TopArtists = []ArtistCount{}
	}
	out.TopByTime, err = QueryAll(s.DB, func(rows *sql.Rows, hit *TimeHit) error {
		var sec float64
		if err := rows.Scan(&hit.TrackID, &hit.Title, &hit.Artist, &sec); err != nil {
			return err
		}
		hit.ListenedSec = roundSec(sec)
		return nil
	}, `
SELECT h.track_id, COALESCE(t.title,''), COALESCE(t.artist,''), COALESCE(SUM(h.listened_sec), 0)
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action IN ('track_end','skip')
GROUP BY h.track_id, t.title, t.artist
HAVING COALESCE(SUM(h.listened_sec), 0) > 0
ORDER BY SUM(h.listened_sec) DESC, h.track_id
LIMIT ?`, limitArgs...)
	if err != nil {
		return out, err
	}
	if out.TopByTime == nil {
		out.TopByTime = []TimeHit{}
	}
	out.TopGenres, err = QueryAll(s.DB, func(rows *sql.Rows, genre *GenreListen) error {
		return rows.Scan(&genre.Genre, &genre.Plays)
	}, `
SELECT g.name, COUNT(*)
FROM listening_history h
JOIN track_genres tg ON tg.track_id = h.track_id
JOIN genres g ON g.id = tg.genre_id
WHERE `+where+` AND h.action = 'track_start'
GROUP BY g.name
ORDER BY COUNT(*) DESC, g.name
LIMIT 3`, args...)
	if err != nil {
		return out, err
	}
	if out.TopGenres == nil {
		out.TopGenres = []GenreListen{}
	}
	var opener ListenHit
	err = s.DB.QueryRow(`
SELECT h.track_id, COALESCE(t.title,''), COALESCE(t.artist,'')
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action = 'track_start'
ORDER BY h.ts, h.id
LIMIT 1`, args...).Scan(&opener.TrackID, &opener.Title, &opener.Artist)
	if err == sql.ErrNoRows {
		err = nil
	} else if err != nil {
		return out, err
	} else if opener.TrackID != 0 {
		out.Opener = &opener
	}
	parts, err := QueryAll(s.DB, func(rows *sql.Rows, part *DaypartListen) error {
		var sec float64
		if err := rows.Scan(&part.Daypart, &sec); err != nil {
			return err
		}
		part.ListenedSec = roundSec(sec)
		return nil
	}, `
SELECT COALESCE(NULLIF(h.daypart,''), 'unknown'), COALESCE(SUM(h.listened_sec), 0)
FROM listening_history h
WHERE `+where+` AND h.action IN ('track_end','skip')
GROUP BY 1`, args...)
	if err != nil {
		return out, err
	}
	out.Dayparts = orderDayparts(parts)
	weekdayRows, err := QueryAll(s.DB, func(rows *sql.Rows, row *WeekdayListen) error {
		var sec float64
		if err := rows.Scan(&row.Weekday, &sec); err != nil {
			return err
		}
		row.ListenedSec = roundSec(sec)
		return nil
	}, `
SELECT h.weekday, COALESCE(SUM(h.listened_sec), 0)
FROM listening_history h
WHERE `+where+` AND h.action IN ('track_end','skip') AND h.weekday IS NOT NULL
GROUP BY h.weekday`, args...)
	if err != nil {
		return out, err
	}
	for _, row := range weekdayRows {
		if row.Weekday >= 0 && row.Weekday < len(out.Weekdays) {
			out.Weekdays[row.Weekday].ListenedSec = row.ListenedSec
		}
	}
	var busiest string
	var busiestSec float64
	err = s.DB.QueryRow(`
SELECT `+day+`, COALESCE(SUM(h.listened_sec), 0)
FROM listening_history h
WHERE `+where+` AND h.action IN ('track_end','skip') AND COALESCE(h.listened_sec, 0) > 0
GROUP BY 1
ORDER BY 2 DESC, 1
LIMIT 1`, args...).Scan(&busiest, &busiestSec)
	if err == sql.ErrNoRows {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	if sec := roundSec(busiestSec); sec > 0 {
		out.BusiestDay = &BusiestDay{Date: busiest, ListenedSec: sec}
	}
	return out, nil
}

func (s *Store) rankedStarts(start, end string, limit int) ([]ListenHit, error) {
	if limit < 1 {
		limit = 50
	}
	where, args := listenWindow(s.ProfileID, start, end)
	hits, err := QueryAll(s.DB, func(rows *sql.Rows, hit *ListenHit) error {
		return rows.Scan(&hit.TrackID, &hit.Title, &hit.Artist, &hit.Plays)
	}, `
SELECT h.track_id, COALESCE(t.title,''), COALESCE(t.artist,''), COUNT(*)
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action = 'track_start'
GROUP BY h.track_id, t.title, t.artist
ORDER BY COUNT(*) DESC, h.track_id
LIMIT ?`, append(args, limit)...)
	if hits == nil {
		hits = []ListenHit{}
	}
	return hits, err
}

func (s *Store) listenMonths(start, end string) ([]MonthListen, error) {
	where, args := listenWindow(s.ProfileID, start, end)
	months, err := QueryAll(s.DB, func(rows *sql.Rows, row *MonthListen) error {
		var sec float64
		if err := rows.Scan(&row.Month, &sec); err != nil {
			return err
		}
		row.ListenedSec = roundSec(sec)
		return nil
	}, `
SELECT `+s.Dialect.MonthNumUTC("h.ts")+`, COALESCE(SUM(h.listened_sec), 0)
FROM listening_history h
WHERE `+where+` AND h.action IN ('track_end','skip') AND COALESCE(h.listened_sec, 0) > 0
GROUP BY 1
ORDER BY 1`, args...)
	if months == nil {
		months = []MonthListen{}
	}
	if err != nil {
		return months, err
	}
	hits, err := s.monthHits(start, end)
	if err != nil {
		return months, err
	}
	return mergeMonthHits(months, hits), nil
}

type monthHit struct {
	Month   int
	TrackID int64
	Title   string
	Artist  string
	Plays   int
}

func (s *Store) monthHits(start, end string) ([]monthHit, error) {
	where, args := listenWindow(s.ProfileID, start, end)
	month := s.Dialect.MonthNumUTC("h.ts")
	hits, err := QueryAll(s.DB, func(rows *sql.Rows, hit *monthHit) error {
		return rows.Scan(&hit.Month, &hit.TrackID, &hit.Title, &hit.Artist, &hit.Plays)
	}, `
SELECT month, track_id, title, artist, plays FROM (
  SELECT month, track_id, title, artist, plays,
         ROW_NUMBER() OVER (PARTITION BY month ORDER BY plays DESC, track_id) AS n
  FROM (
    SELECT `+month+` AS month, h.track_id AS track_id,
           COALESCE(t.title, '') AS title, COALESCE(t.artist, '') AS artist,
           COUNT(*) AS plays
    FROM listening_history h
    JOIN tracks t ON t.id = h.track_id
    WHERE `+where+` AND h.action = 'track_start'
    GROUP BY 1, h.track_id, t.title, t.artist
  ) counted
) ranked
WHERE n = 1
ORDER BY month`, args...)
	if hits == nil {
		hits = []monthHit{}
	}
	return hits, err
}

func mergeMonthHits(months []MonthListen, hits []monthHit) []MonthListen {
	byMonth := map[int]monthHit{}
	for _, hit := range hits {
		byMonth[hit.Month] = hit
	}
	seen := map[int]bool{}
	for i := range months {
		seen[months[i].Month] = true
		hit, ok := byMonth[months[i].Month]
		if !ok {
			continue
		}
		months[i].TrackID = hit.TrackID
		months[i].Title = hit.Title
		months[i].Artist = hit.Artist
		months[i].Plays = hit.Plays
	}
	for _, hit := range hits {
		if seen[hit.Month] {
			continue
		}
		months = append(months, MonthListen{
			Month:   hit.Month,
			TrackID: hit.TrackID,
			Title:   hit.Title,
			Artist:  hit.Artist,
			Plays:   hit.Plays,
		})
	}
	sort.Slice(months, func(i, j int) bool { return months[i].Month < months[j].Month })
	return months
}

func (s *Store) tasteShift(start, end string, byMonth bool) (*TasteShift, error) {
	bucket := s.Dialect.MonthNumUTC("h.ts")
	if !byMonth {
		bucket = "CASE WHEN " + s.Dialect.DayNumUTC("h.ts") + " <= 15 THEN 1 ELSE 2 END"
	}
	where, args := listenWindow(s.ProfileID, start, end)
	artists, err := QueryAll(s.DB, func(rows *sql.Rows, hit *tasteRow) error {
		return rows.Scan(&hit.Bucket, &hit.Name, &hit.Plays)
	}, `
SELECT `+bucket+`, COALESCE(NULLIF(t.artist, ''), ''), COUNT(*)
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action = 'track_start' AND t.artist != ''
GROUP BY 1, t.artist
ORDER BY 1, COUNT(*) DESC, t.artist`, args...)
	if err != nil {
		return nil, err
	}
	genres, err := QueryAll(s.DB, func(rows *sql.Rows, hit *tasteRow) error {
		return rows.Scan(&hit.Bucket, &hit.Name, &hit.Plays)
	}, `
SELECT `+bucket+`, g.name, COUNT(*)
FROM listening_history h
JOIN track_genres tg ON tg.track_id = h.track_id
JOIN genres g ON g.id = tg.genre_id
WHERE `+where+` AND h.action = 'track_start'
GROUP BY 1, g.name
ORDER BY 1, COUNT(*) DESC, g.name`, args...)
	if err != nil {
		return nil, err
	}
	from, to := polesFromBuckets(artists, genres)
	if from.Artist == "" && to.Artist == "" && from.Genre == "" && to.Genre == "" {
		return nil, nil
	}
	if from.Artist == to.Artist && from.Genre == to.Genre && from.Month == to.Month {
		return nil, nil
	}
	if !byMonth {
		from.Label = "начало"
		to.Label = "конец"
		from.Month, to.Month = 0, 0
	}
	if from.Artist != "" {
		from.TrackID, from.Title, err = s.tasteCover(where, args, bucket, poleKey(from, byMonth), from.Artist)
		if err != nil {
			return nil, err
		}
	}
	if to.Artist != "" {
		to.TrackID, to.Title, err = s.tasteCover(where, args, bucket, poleKey(to, byMonth), to.Artist)
		if err != nil {
			return nil, err
		}
	}
	return &TasteShift{
		From: from,
		To:   to,
		Held: from.Artist != "" && from.Artist == to.Artist && from.Genre == to.Genre,
	}, nil
}

type tasteRow struct {
	Bucket int
	Name   string
	Plays  int
}

func polesFromBuckets(artists, genres []tasteRow) (TastePole, TastePole) {
	type named struct {
		Name  string
		Plays int
	}
	topArtist := map[int]named{}
	topGenre := map[int]named{}
	order := []int{}
	seen := map[int]bool{}
	for _, row := range artists {
		if _, ok := topArtist[row.Bucket]; !ok {
			topArtist[row.Bucket] = named{row.Name, row.Plays}
		}
		if !seen[row.Bucket] {
			seen[row.Bucket] = true
			order = append(order, row.Bucket)
		}
	}
	for _, row := range genres {
		if _, ok := topGenre[row.Bucket]; !ok {
			topGenre[row.Bucket] = named{row.Name, row.Plays}
		}
		if !seen[row.Bucket] {
			seen[row.Bucket] = true
			order = append(order, row.Bucket)
		}
	}
	if len(order) < 2 {
		return TastePole{}, TastePole{}
	}
	sort.Ints(order)
	first, last := order[0], order[len(order)-1]
	from := TastePole{Month: first, Artist: topArtist[first].Name, Genre: topGenre[first].Name, Plays: topArtist[first].Plays}
	to := TastePole{Month: last, Artist: topArtist[last].Name, Genre: topGenre[last].Name, Plays: topArtist[last].Plays}
	return from, to
}

func poleKey(pole TastePole, byMonth bool) int {
	if byMonth {
		return pole.Month
	}
	if pole.Label == "конец" {
		return 2
	}
	return 1
}

func (s *Store) tasteCover(where string, args []any, bucket string, key int, artist string) (int64, string, error) {
	var id int64
	var title string
	err := s.DB.QueryRow(`
SELECT h.track_id, COALESCE(t.title, '')
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action = 'track_start' AND t.artist = ? AND (`+bucket+`) = ?
GROUP BY h.track_id, t.title
ORDER BY COUNT(*) DESC, h.track_id
LIMIT 1`, append(args, artist, key)...).Scan(&id, &title)
	if err == sql.ErrNoRows {
		return 0, "", nil
	}
	return id, title, err
}

// periodFinds picks a rare artist and the artists first heard in [start, end).
// skip is the window's top artist, so the rare card and the discoveries are
// not a repeat of that slide.
func (s *Store) periodFinds(start, end, skip string) (*RareListen, []ListenHit, error) {
	found := []ListenHit{}
	rare, err := s.rareArtist(start, end, skip)
	if err != nil {
		return nil, found, err
	}
	found, err = s.discoveries(start, end, skip)
	return rare, found, err
}

func (s *Store) rareArtist(start, end, skip string) (*RareListen, error) {
	where, args := listenWindow(s.ProfileID, start, end)
	var rare RareListen
	err := s.DB.QueryRow(`
SELECT artist, plays, catalog FROM (
  SELECT COALESCE(NULLIF(t.artist, ''), '') AS artist,
         COUNT(*) AS plays,
         (SELECT COUNT(*) FROM tracks c WHERE c.artist = t.artist) AS catalog
  FROM listening_history h
  JOIN tracks t ON t.id = h.track_id
  WHERE `+where+` AND h.action = 'track_start'
  GROUP BY t.artist
)
WHERE artist != '' AND artist != ?
ORDER BY catalog ASC, plays ASC, artist
LIMIT 1`, append(args, skip)...).Scan(&rare.Artist, &rare.Plays, &rare.CatalogTracks)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	err = s.DB.QueryRow(`
SELECT h.track_id, COALESCE(t.title, '')
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action = 'track_start' AND t.artist = ?
GROUP BY h.track_id, t.title
ORDER BY COUNT(*) DESC, h.track_id
LIMIT 1`, append(args, rare.Artist)...).Scan(&rare.TrackID, &rare.Title)
	if err == sql.ErrNoRows {
		return &rare, nil
	}
	return &rare, err
}

func (s *Store) discoveries(start, end, skip string) ([]ListenHit, error) {
	rows, err := QueryAll(s.DB, func(rows *sql.Rows, hit *struct {
		Artist string
		Plays  int
	}) error {
		return rows.Scan(&hit.Artist, &hit.Plays)
	}, `
SELECT artist, plays FROM (
  SELECT COALESCE(NULLIF(t.artist, ''), '') AS artist,
         SUM(CASE WHEN h.ts >= ? AND h.ts < ? THEN 1 ELSE 0 END) AS plays,
         MIN(h.ts) AS first_ts
  FROM listening_history h
  JOIN tracks t ON t.id = h.track_id
  WHERE h.profile_id = ? AND h.action = 'track_start'
  GROUP BY 1
)
WHERE artist != '' AND artist != ?
  AND plays > 0 AND first_ts >= ? AND first_ts < ?
ORDER BY plays DESC, artist
LIMIT 5`, start, end, s.ProfileID, skip, start, end)
	if err != nil {
		return []ListenHit{}, err
	}
	where, windowArgs := listenWindow(s.ProfileID, start, end)
	hits := make([]ListenHit, 0, len(rows))
	for _, row := range rows {
		var hit ListenHit
		hit.Artist = row.Artist
		hit.Plays = row.Plays
		err = s.DB.QueryRow(`
SELECT h.track_id, COALESCE(t.title, '')
FROM listening_history h
JOIN tracks t ON t.id = h.track_id
WHERE `+where+` AND h.action = 'track_start' AND t.artist = ?
ORDER BY h.ts, h.id
LIMIT 1`, append(windowArgs, row.Artist)...).Scan(&hit.TrackID, &hit.Title)
		if err == sql.ErrNoRows {
			continue
		}
		if err != nil {
			return []ListenHit{}, err
		}
		hits = append(hits, hit)
	}
	return hits, nil
}

func listenWindow(profile any, start, end string) (string, []any) {
	clause := "h.profile_id = ? AND h.ts >= ?"
	args := []any{profile, start}
	if end != "" {
		clause += " AND h.ts < ?"
		args = append(args, end)
	}
	return clause, args
}

func roundSec(v float64) int {
	if v <= 0 {
		return 0
	}
	return int(v + 0.5)
}

func splitListened(sec int) ListenDuration {
	if sec < 0 {
		sec = 0
	}
	return ListenDuration{
		Days:    sec / 86400,
		Hours:   (sec % 86400) / 3600,
		Minutes: (sec % 3600) / 60,
		Seconds: sec % 60,
	}
}

func orderDayparts(raw []DaypartListen) []DaypartListen {
	known := []string{"morning", "afternoon", "evening", "night"}
	by := map[string]int{}
	for _, row := range raw {
		if row.ListenedSec <= 0 || row.Daypart == "" {
			continue
		}
		by[row.Daypart] += row.ListenedSec
	}
	out := make([]DaypartListen, 0, len(by))
	for _, name := range known {
		sec, ok := by[name]
		if !ok {
			continue
		}
		out = append(out, DaypartListen{Daypart: name, ListenedSec: sec})
		delete(by, name)
	}
	extra := make([]string, 0, len(by))
	for name := range by {
		extra = append(extra, name)
	}
	sort.Strings(extra)
	for _, name := range extra {
		out = append(out, DaypartListen{Daypart: name, ListenedSec: by[name]})
	}
	return out
}

func (s *Store) OutcomeMetrics(days int) (Metrics, error) {
	if days < 1 {
		days = 7
	}
	var metrics Metrics
	metrics.WindowDays = days
	overall, err := s.metricSlices(days, "overall", "'all'")
	if err != nil {
		return metrics, err
	}
	if len(overall) > 0 {
		metrics.Overall = overall[0]
	}
	hour := s.Dialect.HourUTC("i.played_at")
	dimensions := []struct {
		name string
		sql  string
	}{
		{"source", "i.source"},
		{"daypart", `CASE
			WHEN i.played_at IS NULL THEN 'unplayed'
			WHEN ` + hour + ` BETWEEN 5 AND 11 THEN 'morning'
			WHEN ` + hour + ` BETWEEN 12 AND 16 THEN 'afternoon'
			WHEN ` + hour + ` BETWEEN 17 AND 22 THEN 'evening'
			ELSE 'night' END`},
		{"maturity", "COALESCE(NULLIF(i.maturity,''), 'unknown')"},
		{"date", s.Dialect.DateUTC("i.queued_at")},
	}
	for _, dimension := range dimensions {
		slices, err := s.metricSlices(days, dimension.name, dimension.sql)
		if err != nil {
			return metrics, err
		}
		metrics.Breakdowns = append(metrics.Breakdowns, slices...)
	}
	metrics.Baseline, err = s.baselineStatus()
	if err != nil {
		return metrics, err
	}
	metrics.Listens7d = metrics.Overall.Played
	metrics.Skips7d = metrics.Overall.EarlySkips
	metrics.SkipRate7d = metrics.Overall.EarlySkipRate
	metrics.Completes7d = metrics.Overall.Finished
	metrics.UniqueArtists7d = metrics.Overall.UniqueArtists
	for _, slice := range metrics.Breakdowns {
		switch {
		case slice.Dimension == "source" && isExploreMetricSource(slice.Value):
			metrics.ExploreShown += slice.Played
			metrics.ExploreSkips += slice.EarlySkips
			metrics.ExploreComplete += slice.Finished
		case slice.Dimension == "source" && isExploitMetricSource(slice.Value):
			metrics.ExploitShown += slice.Played
			metrics.ExploitSkips += slice.EarlySkips
			metrics.ExploitComplete += slice.Finished
		}
	}
	if metrics.ExploreShown > 0 {
		metrics.ExploreSkipRate = float64(metrics.ExploreSkips) / float64(metrics.ExploreShown)
		metrics.ExploreCompRate = float64(metrics.ExploreComplete) / float64(metrics.ExploreShown)
	}
	if metrics.ExploitShown > 0 {
		metrics.ExploitSkipRate = float64(metrics.ExploitSkips) / float64(metrics.ExploitShown)
		metrics.ExploitCompRate = float64(metrics.ExploitComplete) / float64(metrics.ExploitShown)
	}
	return metrics, nil
}

func (s *Store) metricSlices(days int, dimension, expression string) ([]MetricSlice, error) {
	query := fmt.Sprintf(`
SELECT %s AS slice_key,
       COUNT(*),
		SUM(CASE WHEN i.played_at IS NOT NULL THEN 1 ELSE 0 END),
		SUM(CASE WHEN i.outcome='finished' THEN 1 ELSE 0 END),
		SUM(CASE WHEN i.outcome='partial' THEN 1 ELSE 0 END),
		SUM(CASE WHEN i.outcome='early_skip' THEN 1 ELSE 0 END),
		SUM(CASE WHEN i.outcome='superseded' THEN 1 ELSE 0 END),
		SUM(CASE WHEN i.outcome='abandoned' THEN 1 ELSE 0 END),
		SUM(CASE WHEN EXISTS(
           SELECT 1 FROM listening_history h
           WHERE h.profile_id=i.profile_id AND h.impression_id=i.impression_id AND h.action='like'
       ) THEN 1 ELSE 0 END),
       COUNT(DISTINCT CASE WHEN i.played_at IS NOT NULL THEN NULLIF(t.artist,'') END)
FROM recommendation_impressions i
JOIN tracks t ON t.id=i.track_id
WHERE i.profile_id = ?
  AND i.legacy=0
  AND i.source NOT IN ('manual', 'legacy')
  AND COALESCE(i.mode, '') != 'share'
  AND i.queued_at >= ?
GROUP BY slice_key
ORDER BY slice_key`, expression)
	// Stored instants are UTC ISO-8601 text; a whole-second cutoff without a
	// zone suffix orders correctly against both "Z" and "+00:00" forms.
	cutoff := time.Now().UTC().AddDate(0, 0, -days).Format("2006-01-02T15:04:05")
	return QueryAll(s.DB, func(rows *sql.Rows, slice *MetricSlice) error {
		slice.Dimension = dimension
		if err := rows.Scan(
			&slice.Value, &slice.Impressions, &slice.Played, &slice.Finished,
			&slice.Partial, &slice.EarlySkips, &slice.Superseded,
			&slice.Abandoned, &slice.Likes, &slice.UniqueArtists,
		); err != nil {
			return err
		}
		slice.finish()
		return nil
	}, query, s.ProfileID, cutoff)
}

func (m *MetricSlice) finish() {
	if m.Played > 0 {
		denominator := float64(m.Played)
		m.FinishRate = float64(m.Finished) / denominator
		m.EarlySkipRate = float64(m.EarlySkips) / denominator
		m.LikesPer100 = 100 * float64(m.Likes) / denominator
		m.ArtistDiversity = float64(m.UniqueArtists) / denominator
		m.FinishInterval = wilson(m.Finished, m.Played)
		m.SkipInterval = wilson(m.EarlySkips, m.Played)
		m.LikeInterval = wilson(m.Likes, m.Played)
	}
	m.Sufficient = m.Played >= MetricMinimumSample
}

func (s *Store) baselineStatus() (BaselineStatus, error) {
	status := BaselineStatus{
		MinimumDays:        BaselineMinimumDays,
		MinimumImpressions: BaselineMinimumImpressions,
	}
	var started string
	err := s.DB.QueryRow(`
SELECT COALESCE(MIN(played_at), ''), COUNT(*)
FROM recommendation_impressions
WHERE profile_id = ? AND legacy=0 AND source NOT IN ('manual','legacy')
  AND COALESCE(mode, '') != 'share' AND played_at IS NOT NULL`,
		s.ProfileID,
	).Scan(&started, &status.EligibleImpressions)
	if err != nil {
		return status, err
	}
	status.StartedAt = started
	var elapsed float64
	if at, ok := parseTimestamp(started); ok {
		elapsed = time.Since(at).Hours() / 24
		status.ObservedDays = int(math.Floor(elapsed)) + 1
	}
	status.Ready = elapsed >= BaselineMinimumDays &&
		status.EligibleImpressions >= BaselineMinimumImpressions
	return status, nil
}

func wilson(successes, total int) Interval {
	if total <= 0 {
		return Interval{}
	}
	const z = 1.959963984540054
	n := float64(total)
	p := float64(successes) / n
	denominator := 1 + z*z/n
	center := (p + z*z/(2*n)) / denominator
	margin := z * math.Sqrt((p*(1-p)+z*z/(4*n))/n) / denominator
	return Interval{Low: math.Max(0, center-margin), High: math.Min(1, center+margin)}
}

func dayPart(h int) string {
	switch {
	case h >= 5 && h < 12:
		return "morning"
	case h >= 12 && h < 17:
		return "afternoon"
	case h >= 17 && h < 23:
		return "evening"
	default:
		return "night"
	}
}

// DayPart is the exported name for API/queue blending.
func DayPart(h int) string { return dayPart(h) }

func isExploreMetricSource(source string) bool {
	switch source {
	case "explore", "explore_adjacent", "resurface", "new_in_library", "wildcard":
		return true
	default:
		return false
	}
}

func isExploitMetricSource(source string) bool {
	switch source {
	case "exploit", "transition", "radio_start", "refill":
		return true
	default:
		return false
	}
}

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// parseTimestamp reads a stored UTC instant: RFC 3339 as written by Go and
// Python, or SQLite's legacy "YYYY-MM-DD HH:MM:SS".
func parseTimestamp(value string) (time.Time, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05", "2006-01-02T15:04:05"} {
		if t, err := time.Parse(layout, value); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

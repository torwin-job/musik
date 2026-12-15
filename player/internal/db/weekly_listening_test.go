package db

import (
	"testing"
	"time"
)

func TestWeeklyListeningCountsTimeAndTops(t *testing.T) {
	store, _ := openTestStore(t)
	if _, err := store.DB.Exec(
		`INSERT INTO tracks(id, path, title, artist, duration, created_at, updated_at)
		 VALUES (1, '/a.flac', 'Alpha', 'North', 180, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
		        (2, '/b.flac', 'Beta', 'South', 200, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
	); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	rows := []struct {
		track              int64
		action, reason     string
		listened, duration float64
	}{
		{1, "track_start", "", 0, 180},
		{1, "track_start", "", 0, 180},
		{1, "track_end", "completed", 170, 180},
		{2, "track_start", "", 0, 200},
		{2, "skip", "skipped", 20, 200},
	}
	for i, row := range rows {
		if _, err := store.DB.Exec(`
INSERT INTO listening_history(profile_id, track_id, ts, action, reason, duration_sec, listened_sec)
VALUES (?,?,?,?,?,?,?)`,
			store.ProfileID, row.track, now, row.action, row.reason, row.duration, row.listened,
		); err != nil {
			t.Fatalf("row %d: %v", i, err)
		}
	}
	metrics, err := store.WeeklyMetrics()
	if err != nil {
		t.Fatal(err)
	}
	got := metrics.Listening
	if got.Plays != 3 || got.Finishes != 1 || got.ListenedSec != 190 {
		t.Fatalf("listening = %+v", got)
	}
	if got.FinishRate < 0.33 || got.FinishRate > 0.34 {
		t.Fatalf("finish rate = %v", got.FinishRate)
	}
	if len(got.TopTracks) != 2 || got.TopTracks[0].TrackID != 1 || got.TopTracks[0].Plays != 2 || got.TopTracks[0].Title != "Alpha" {
		t.Fatalf("top tracks = %+v", got.TopTracks)
	}
	if len(got.TopArtists) != 2 || got.TopArtists[0].Artist != "North" || got.TopArtists[0].Count != 2 {
		t.Fatalf("top artists = %+v", got.TopArtists)
	}
}

func TestListeningMemoryDayAndYear(t *testing.T) {
	store, _ := openTestStore(t)
	if _, err := store.DB.Exec(
		`INSERT INTO tracks(id, path, title, artist, duration, created_at, updated_at)
		 VALUES (1, '/a.flac', 'Alpha', 'North', 180, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
		        (2, '/b.flac', 'Beta', 'South', 200, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
	); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	lastYear := now.AddDate(-1, 0, 0)
	if lastYear.Month() != now.Month() || lastYear.Day() != now.Day() {
		t.Skip("this calendar day did not exist last year")
	}
	other := lastYear.AddDate(0, 0, -3)
	insert := func(track int64, ts time.Time, action, reason string, listened float64) {
		t.Helper()
		if _, err := store.DB.Exec(`
INSERT INTO listening_history(profile_id, track_id, ts, action, reason, duration_sec, listened_sec)
VALUES (?,?,?,?,?,?,?)`,
			store.ProfileID, track, ts.Format(time.RFC3339Nano), action, reason, 180, listened,
		); err != nil {
			t.Fatal(err)
		}
	}
	insert(1, lastYear, "track_start", "", 0)
	insert(1, lastYear.Add(time.Hour), "track_start", "", 0)
	insert(2, other, "track_start", "", 0)
	insert(1, now, "track_start", "", 0)
	insert(1, now, "track_end", "completed", 180)
	insert(2, now.AddDate(0, 0, -10), "track_start", "", 0)

	mem, err := store.ListeningMemory(now)
	if err != nil {
		t.Fatal(err)
	}
	if mem.OnThisDay.Month != int(now.Month()) || mem.OnThisDay.Day != now.Day() {
		t.Fatalf("day = %+v", mem.OnThisDay)
	}
	if len(mem.OnThisDay.Tracks) != 1 || mem.OnThisDay.Tracks[0].TrackID != 1 || mem.OnThisDay.Tracks[0].Plays != 2 {
		t.Fatalf("on this day = %+v", mem.OnThisDay.Tracks)
	}
	if mem.Year.Year != now.Year() || mem.Year.Plays != 2 || mem.Year.Finishes != 1 || mem.Year.ListenedSec != 180 {
		t.Fatalf("year = %+v", mem.Year)
	}
	if mem.Year.Duration != (ListenDuration{Minutes: 3}) {
		t.Fatalf("year duration = %+v", mem.Year.Duration)
	}
	if len(mem.Year.TopTracks) != 2 || mem.Year.TopTracks[0].TrackID != 1 {
		t.Fatalf("year tracks = %+v", mem.Year.TopTracks)
	}
	if mem.Month.Year != now.Year() || mem.Month.Month != int(now.Month()) || mem.Month.ListenedSec != 180 {
		t.Fatalf("month = %+v", mem.Month)
	}
	if mem.Month.Duration != (ListenDuration{Minutes: 3}) {
		t.Fatalf("month duration = %+v", mem.Month.Duration)
	}
	if len(mem.Month.Weekdays) != 7 || len(mem.Year.Weekdays) != 7 {
		t.Fatalf("weekdays month=%d year=%d", len(mem.Month.Weekdays), len(mem.Year.Weekdays))
	}
}

func TestListeningMemoryMonthExcludesOtherMonths(t *testing.T) {
	store, _ := openTestStore(t)
	if _, err := store.DB.Exec(
		`INSERT INTO tracks(id, path, title, artist, duration, created_at, updated_at)
		 VALUES (1, '/a.flac', 'Alpha', 'North', 180, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
		        (2, '/b.flac', 'Beta', 'South', 200, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
		        (3, '/c.flac', 'Gamma', 'East', 180, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
	); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 13, 21, 0, 0, 0, time.UTC)
	long := 2*86400 + 3*3600 + 5*60 + 7
	insert := func(track int64, ts time.Time, action, reason, daypart string, weekday int, listened float64) {
		t.Helper()
		if _, err := store.DB.Exec(`
INSERT INTO listening_history(
  profile_id, track_id, ts, action, reason, daypart, weekday, duration_sec, listened_sec
) VALUES (?,?,?,?,?,?,?,?,?)`,
			store.ProfileID, track, ts.Format(time.RFC3339Nano), action, reason, daypart, weekday, 180, listened,
		); err != nil {
			t.Fatal(err)
		}
	}
	insert(1, now, "track_start", "", "night", 6, 0)
	insert(1, now.Add(time.Minute), "track_end", "completed", "night", 6, float64(long))
	insert(1, now.Add(2*time.Minute), "skip", "skipped", "night", 6, 0)
	insert(2, time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC), "track_start", "", "morning", 2, 0)
	insert(2, time.Date(2026, 12, 2, 9, 1, 0, 0, time.UTC), "track_end", "skipped", "morning", 2, 50)
	insert(1, time.Date(2026, 11, 20, 23, 0, 0, 0, time.UTC), "track_start", "", "night", 4, 0)
	insert(1, time.Date(2026, 11, 20, 23, 1, 0, 0, time.UTC), "track_end", "completed", "night", 4, 1000)
	insert(3, time.Date(2025, 12, 13, 21, 0, 0, 0, time.UTC), "track_start", "", "night", 6, 0)
	insert(3, time.Date(2025, 12, 13, 21, 1, 0, 0, time.UTC), "track_end", "completed", "night", 6, 999)
	if _, err := store.DB.Exec(`INSERT INTO genres(name) VALUES ('Jazz'), ('Rock')`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`
INSERT INTO track_genres(track_id, genre_id)
SELECT 1, id FROM genres WHERE name = 'Rock'
UNION ALL
SELECT 2, id FROM genres WHERE name = 'Jazz'`); err != nil {
		t.Fatal(err)
	}

	mem, err := store.ListeningMemory(now)
	if err != nil {
		t.Fatal(err)
	}
	monthSec := long + 50
	if mem.Month.ListenedSec != monthSec || mem.Month.Plays != 2 || mem.Month.Finishes != 1 || mem.Month.Skips != 1 {
		t.Fatalf("month totals = %+v", mem.Month.PeriodListening)
	}
	if mem.Month.Duration != (ListenDuration{Days: 2, Hours: 3, Minutes: 5, Seconds: 57}) {
		t.Fatalf("month duration = %+v", mem.Month.Duration)
	}
	if mem.Month.ActiveDays != 2 || mem.Month.DistinctTracks != 2 || mem.Month.DistinctArtists != 2 {
		t.Fatalf("month breadth = days %d tracks %d artists %d", mem.Month.ActiveDays, mem.Month.DistinctTracks, mem.Month.DistinctArtists)
	}
	if mem.Month.BusiestDay == nil || mem.Month.BusiestDay.Date != "2026-12-13" || mem.Month.BusiestDay.ListenedSec != long {
		t.Fatalf("month busiest = %+v", mem.Month.BusiestDay)
	}
	if len(mem.Month.Dayparts) != 2 || mem.Month.Dayparts[0].Daypart != "morning" || mem.Month.Dayparts[0].ListenedSec != 50 ||
		mem.Month.Dayparts[1].Daypart != "night" || mem.Month.Dayparts[1].ListenedSec != long {
		t.Fatalf("month dayparts = %+v", mem.Month.Dayparts)
	}
	if mem.Month.Weekdays[2].ListenedSec != 50 || mem.Month.Weekdays[6].ListenedSec != long || mem.Month.Weekdays[4].ListenedSec != 0 {
		t.Fatalf("month weekdays = %+v", mem.Month.Weekdays)
	}
	if len(mem.Month.TopByTime) != 2 || mem.Month.TopByTime[0].TrackID != 1 || mem.Month.TopByTime[0].ListenedSec != long {
		t.Fatalf("month by time = %+v", mem.Month.TopByTime)
	}

	yearSec := monthSec + 1000
	if mem.Year.ListenedSec != yearSec || mem.Year.Plays != 3 || mem.Year.Finishes != 2 || mem.Year.Skips != 1 {
		t.Fatalf("year totals = %+v", mem.Year.PeriodListening)
	}
	if mem.Year.Duration != (ListenDuration{Days: 2, Hours: 3, Minutes: 22, Seconds: 37}) {
		t.Fatalf("year duration = %+v", mem.Year.Duration)
	}
	if mem.Year.ActiveDays != 3 || mem.Year.DistinctTracks != 2 || mem.Year.DistinctArtists != 2 {
		t.Fatalf("year breadth = days %d tracks %d artists %d", mem.Year.ActiveDays, mem.Year.DistinctTracks, mem.Year.DistinctArtists)
	}
	if mem.Year.BusiestDay == nil || mem.Year.BusiestDay.Date != "2026-12-13" || mem.Year.BusiestDay.ListenedSec != long {
		t.Fatalf("year busiest = %+v", mem.Year.BusiestDay)
	}
	if mem.Year.Weekdays[4].ListenedSec != 1000 || mem.Year.Weekdays[6].ListenedSec != long {
		t.Fatalf("year weekdays = %+v", mem.Year.Weekdays)
	}
	if len(mem.Year.TopByTime) != 2 || mem.Year.TopByTime[0].TrackID != 1 || mem.Year.TopByTime[0].ListenedSec != long+1000 {
		t.Fatalf("year by time = %+v", mem.Year.TopByTime)
	}
	if mem.Month.Opener == nil || mem.Month.Opener.TrackID != 2 || mem.Month.Opener.Title != "Beta" {
		t.Fatalf("month opener = %+v", mem.Month.Opener)
	}
	if mem.Year.Opener == nil || mem.Year.Opener.TrackID != 1 || mem.Year.Opener.Title != "Alpha" {
		t.Fatalf("year opener = %+v", mem.Year.Opener)
	}
	if len(mem.Month.TopGenres) != 2 || mem.Month.TopGenres[0].Genre != "Jazz" || mem.Month.TopGenres[0].Plays != 1 {
		t.Fatalf("month genres = %+v", mem.Month.TopGenres)
	}
	if len(mem.Year.TopGenres) != 2 || mem.Year.TopGenres[0].Genre != "Rock" || mem.Year.TopGenres[0].Plays != 2 {
		t.Fatalf("year genres = %+v", mem.Year.TopGenres)
	}
	if len(mem.Year.Months) != 2 || mem.Year.Months[0].Month != 11 || mem.Year.Months[0].ListenedSec != 1000 ||
		mem.Year.Months[0].TrackID != 1 || mem.Year.Months[0].Title != "Alpha" || mem.Year.Months[0].Plays != 1 ||
		mem.Year.Months[1].Month != 12 || mem.Year.Months[1].ListenedSec != monthSec ||
		mem.Year.Months[1].TrackID != 1 || mem.Year.Months[1].Plays != 1 {
		t.Fatalf("year months = %+v", mem.Year.Months)
	}
	if len(mem.Year.Playlist) != 2 || mem.Year.Playlist[0].TrackID != 1 || mem.Year.Playlist[0].Plays != 2 || mem.Year.Playlist[1].TrackID != 2 {
		t.Fatalf("year playlist = %+v", mem.Year.Playlist)
	}
	if len(mem.Month.Playlist) != 2 || mem.Month.Playlist[0].Plays != 1 {
		t.Fatalf("month playlist = %+v", mem.Month.Playlist)
	}
	if mem.Month.Rare == nil || mem.Month.Rare.Artist != "South" || mem.Month.Rare.CatalogTracks != 1 || mem.Month.Rare.TrackID != 2 {
		t.Fatalf("month rare = %+v", mem.Month.Rare)
	}
	if mem.Year.Rare == nil || mem.Year.Rare.Artist != "South" || mem.Year.Rare.Title != "Beta" {
		t.Fatalf("year rare = %+v", mem.Year.Rare)
	}
	if len(mem.Month.Discoveries) != 1 || mem.Month.Discoveries[0].Artist != "South" || mem.Month.Discoveries[0].TrackID != 2 {
		t.Fatalf("month discoveries = %+v", mem.Month.Discoveries)
	}
	if len(mem.Year.Discoveries) != 1 || mem.Year.Discoveries[0].Artist != "South" {
		t.Fatalf("year discoveries = %+v", mem.Year.Discoveries)
	}
	if mem.Month.Taste != nil {
		t.Fatalf("month taste = %+v", mem.Month.Taste)
	}
	if mem.Year.Taste == nil || mem.Year.Taste.From.Month != 11 || mem.Year.Taste.From.Artist != "North" ||
		mem.Year.Taste.From.Genre != "Rock" || mem.Year.Taste.To.Month != 12 || mem.Year.Taste.To.Artist != "North" ||
		mem.Year.Taste.To.Genre != "Jazz" || mem.Year.Taste.Held {
		t.Fatalf("year taste = %+v", mem.Year.Taste)
	}
}

func TestListeningMemoryTasteShift(t *testing.T) {
	store, _ := openTestStore(t)
	if _, err := store.DB.Exec(
		`INSERT INTO tracks(id, path, title, artist, duration, created_at, updated_at)
		 VALUES (1, '/a.flac', 'Alpha', 'North', 180, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
		        (2, '/b.flac', 'Beta', 'South', 200, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`INSERT INTO genres(name) VALUES ('Jazz'), ('Rock')`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`
INSERT INTO track_genres(track_id, genre_id)
SELECT 1, id FROM genres WHERE name = 'Rock'
UNION ALL
SELECT 2, id FROM genres WHERE name = 'Jazz'`); err != nil {
		t.Fatal(err)
	}
	insert := func(track int64, ts time.Time) {
		t.Helper()
		if _, err := store.DB.Exec(`
INSERT INTO listening_history(profile_id, track_id, ts, action, duration_sec, listened_sec)
VALUES (?,?,?,?,?,?)`,
			store.ProfileID, track, ts.Format(time.RFC3339Nano), "track_start", 180, 0,
		); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Date(2026, 12, 20, 21, 0, 0, 0, time.UTC)
	insert(1, time.Date(2026, 1, 8, 12, 0, 0, 0, time.UTC))
	insert(2, time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC))
	insert(1, now)
	insert(1, now.Add(time.Minute))

	mem, err := store.ListeningMemory(now)
	if err != nil {
		t.Fatal(err)
	}
	if mem.Month.Taste == nil || mem.Month.Taste.From.Label != "начало" || mem.Month.Taste.From.Artist != "South" ||
		mem.Month.Taste.From.Genre != "Jazz" || mem.Month.Taste.From.TrackID != 2 ||
		mem.Month.Taste.To.Label != "конец" || mem.Month.Taste.To.Artist != "North" ||
		mem.Month.Taste.To.Genre != "Rock" || mem.Month.Taste.To.TrackID != 1 || mem.Month.Taste.Held {
		t.Fatalf("month taste = %+v", mem.Month.Taste)
	}
	if mem.Year.Taste == nil || mem.Year.Taste.From.Month != 1 || mem.Year.Taste.From.Artist != "North" ||
		mem.Year.Taste.From.Genre != "Rock" || mem.Year.Taste.To.Month != 12 || mem.Year.Taste.To.Artist != "North" ||
		mem.Year.Taste.To.Genre != "Rock" || !mem.Year.Taste.Held {
		t.Fatalf("year taste = %+v", mem.Year.Taste)
	}
}

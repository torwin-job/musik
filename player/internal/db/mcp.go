package db

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
)

var (
	ErrMCPTokenInvalid  = errors.New("mcp token is invalid")
	ErrMCPTokenNotFound = errors.New("mcp token not found")
	ErrMCPTokenName     = errors.New("mcp token name is required")
	ErrMCPTokenScopes   = errors.New("invalid mcp token scopes")
)

// MCPScope names one capability area of an MCP token.
type MCPScope string

const (
	MCPScopeRead    MCPScope = "read"
	MCPScopeControl MCPScope = "control"
	MCPScopeEdit    MCPScope = "edit"
	MCPScopePlugins MCPScope = "plugins"
)

var AllMCPScopes = []string{string(MCPScopeRead), string(MCPScopeControl), string(MCPScopeEdit), string(MCPScopePlugins)}

type MCPToken struct {
	ID          string   `json:"id"`
	UserID      string   `json:"user_id,omitempty"`
	ProfileID   string   `json:"profile_id"`
	ProfileName string   `json:"profile_name,omitempty"`
	Name        string   `json:"name"`
	Scopes      []string `json:"scopes"`
	CreatedAt   string   `json:"created_at"`
	LastUsedAt  *string  `json:"last_used_at,omitempty"`
	ExpiresAt   string   `json:"expires_at"`
	RevokedAt   *string  `json:"revoked_at,omitempty"`
}

type MCPAuth struct {
	TokenID     string
	UserID      string
	ProfileID   string
	ProfileName string
	IsDefault   bool
	Admin       bool
	Scopes      []string
}

func NormalizeMCPScopes(scopes []string) ([]string, error) {
	if len(scopes) == 0 {
		return append([]string(nil), AllMCPScopes...), nil
	}
	allowed := map[string]bool{}
	for _, s := range AllMCPScopes {
		allowed[s] = true
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(scopes))
	for _, raw := range scopes {
		s := strings.ToLower(strings.TrimSpace(raw))
		if !allowed[s] {
			return nil, ErrMCPTokenScopes
		}
		if seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	if len(out) == 0 {
		return nil, ErrMCPTokenScopes
	}
	return out, nil
}

func splitScopes(raw string) []string {
	out := []string{}
	for _, part := range strings.Split(raw, ",") {
		if p := strings.TrimSpace(part); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// CreateMCPToken issues a user-bound token. userID is empty in single-user
// mode; profileID is always required and validated.
func (s *Store) CreateMCPToken(ctx context.Context, userID, profileID, name string, scopes []string, expires time.Time) (MCPToken, string, error) {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 128 {
		return MCPToken{}, "", ErrMCPTokenName
	}
	scopes, err := NormalizeMCPScopes(scopes)
	if err != nil {
		return MCPToken{}, "", err
	}
	if !expires.After(time.Now()) {
		return MCPToken{}, "", errors.New("mcp token expiry must be in the future")
	}
	if profileID == "" {
		return MCPToken{}, "", ErrProfileNotFound
	}
	var profileName string
	var query string
	var args []any
	if userID == "" {
		query = `SELECT name FROM profiles WHERE id = ? AND deleted_at IS NULL`
		args = []any{profileID}
	} else {
		query = `SELECT p.name FROM profiles p JOIN users u ON u.id = p.owner_user_id
WHERE p.id = ? AND p.owner_user_id = ? AND p.deleted_at IS NULL AND u.status = 'active'`
		args = []any{profileID, userID}
	}
	if err := s.DB.QueryRowContext(ctx, query, args...).Scan(&profileName); errors.Is(err, sql.ErrNoRows) {
		return MCPToken{}, "", ErrProfileNotFound
	} else if err != nil {
		return MCPToken{}, "", err
	}
	secret := "musik_mcp_" + mustRandomSecret()
	now := time.Now().UTC()
	token := MCPToken{
		ID: uuid.NewString(), UserID: userID, ProfileID: profileID, ProfileName: profileName,
		Name: name, Scopes: scopes, CreatedAt: deviceTokenTimestamp(now),
		ExpiresAt: deviceTokenTimestamp(expires.UTC()),
	}
	var uid any
	if userID != "" {
		uid = userID
	}
	if _, err := s.DB.ExecContext(ctx, `
INSERT INTO mcp_tokens(id, secret_hash, user_id, profile_id, name, scopes, created_at, expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		token.ID, secretHash(secret), uid, profileID, name, strings.Join(scopes, ","), token.CreatedAt, token.ExpiresAt); err != nil {
		return MCPToken{}, "", err
	}
	return token, secret, nil
}

func mustRandomSecret() string {
	secret, err := randomSecret()
	if err != nil {
		panic(err)
	}
	return secret
}

// ListMCPTokens lists tokens owned by userID (all their profiles) or, in
// single-user mode when userID is empty, tokens of that installation profile.
func (s *Store) ListMCPTokens(ctx context.Context, userID, profileID string) ([]MCPToken, error) {
	query := `
SELECT t.id, COALESCE(t.user_id, ''), t.profile_id, p.name, t.name, t.scopes,
       t.created_at, t.last_used_at, t.expires_at, t.revoked_at
FROM mcp_tokens t
JOIN profiles p ON p.id = t.profile_id
`
	var args []any
	if userID == "" {
		query += `WHERE t.user_id IS NULL AND t.profile_id = ?`
		args = append(args, profileID)
	} else {
		query += `WHERE t.user_id = ?`
		args = append(args, userID)
	}
	query += ` ORDER BY t.created_at DESC, t.id DESC`
	rows, err := s.DB.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []MCPToken{}
	for rows.Next() {
		var token MCPToken
		var scopes string
		var lastUsed, revoked sql.NullString
		if err := rows.Scan(
			&token.ID, &token.UserID, &token.ProfileID, &token.ProfileName, &token.Name, &scopes,
			&token.CreatedAt, &lastUsed, &token.ExpiresAt, &revoked,
		); err != nil {
			return nil, err
		}
		token.Scopes = splitScopes(scopes)
		if lastUsed.Valid {
			token.LastUsedAt = &lastUsed.String
		}
		if revoked.Valid {
			token.RevokedAt = &revoked.String
		}
		out = append(out, token)
	}
	return out, rows.Err()
}

func (s *Store) RevokeMCPToken(ctx context.Context, userID, profileID, tokenID string) error {
	now := deviceTokenTimestamp(time.Now())
	var result sql.Result
	var err error
	if userID == "" {
		result, err = s.DB.ExecContext(ctx, `
UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND user_id IS NULL AND profile_id = ? AND revoked_at IS NULL`,
			now, tokenID, profileID)
	} else {
		result, err = s.DB.ExecContext(ctx, `
UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
			now, tokenID, userID)
	}
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n > 0 {
		return nil
	}
	var count int
	if userID == "" {
		err = s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM mcp_tokens WHERE id = ? AND user_id IS NULL AND profile_id = ?`, tokenID, profileID).Scan(&count)
	} else {
		err = s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM mcp_tokens WHERE id = ? AND user_id = ?`, tokenID, userID).Scan(&count)
	}
	if err != nil {
		return err
	}
	if count == 0 {
		return ErrMCPTokenNotFound
	}
	return nil
}

// AuthenticateMCPToken validates a bearer secret and resolves its profile.
// The caller additionally checks single-user vs multi-user mode.
func (s *Store) AuthenticateMCPToken(ctx context.Context, secret string) (MCPAuth, error) {
	if secret == "" {
		return MCPAuth{}, ErrMCPTokenInvalid
	}
	var row struct {
		ID             string
		UserID         sql.NullString
		ProfileID      string
		ProfileName    string
		IsDefault      int
		Scopes         string
		ExpiresAt      string
		RevokedAt      sql.NullString
		ProfileDeleted sql.NullString
		UserStatus     sql.NullString
		AdminRoles     int
	}
	err := s.DB.QueryRowContext(ctx, `
SELECT t.id, t.user_id, t.profile_id, p.name, p.is_default, t.scopes, t.expires_at, t.revoked_at,
       p.deleted_at, u.status,
       (SELECT COUNT(*) FROM user_roles ur WHERE ur.user_id = t.user_id AND ur.role = 'admin')
FROM mcp_tokens t
JOIN profiles p ON p.id = t.profile_id
LEFT JOIN users u ON u.id = t.user_id
WHERE t.secret_hash = ?`, secretHash(secret)).Scan(
		&row.ID, &row.UserID, &row.ProfileID, &row.ProfileName, &row.IsDefault, &row.Scopes,
		&row.ExpiresAt, &row.RevokedAt, &row.ProfileDeleted, &row.UserStatus, &row.AdminRoles,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return MCPAuth{}, ErrMCPTokenInvalid
	}
	if err != nil {
		return MCPAuth{}, err
	}
	now := deviceTokenTimestamp(time.Now())
	if row.RevokedAt.Valid || row.ExpiresAt <= now || row.ProfileDeleted.Valid {
		return MCPAuth{}, ErrMCPTokenInvalid
	}
	auth := MCPAuth{
		TokenID: row.ID, ProfileID: row.ProfileID, ProfileName: row.ProfileName,
		IsDefault: row.IsDefault != 0, Scopes: splitScopes(row.Scopes),
	}
	if row.UserID.Valid && row.UserID.String != "" {
		auth.UserID = row.UserID.String
		if !row.UserStatus.Valid || row.UserStatus.String != "active" {
			return MCPAuth{}, ErrMCPTokenInvalid
		}
		auth.Admin = row.AdminRoles > 0
	} else if row.UserStatus.Valid {
		return MCPAuth{}, ErrMCPTokenInvalid
	} else {
		// Single-user installation: the token is issued by the owner.
		auth.Admin = true
	}
	if !s.ReadOnly {
		_, _ = s.DB.ExecContext(ctx, `UPDATE mcp_tokens SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL`, now, auth.TokenID)
	}
	return auth, nil
}

"""Add MCP tokens, playback devices/commands and playback_state.device_id."""
from alembic import op
from sqlalchemy import Column, ForeignKeyConstraint, Integer, PrimaryKeyConstraint, Text, inspect, text

from musik.db.migrations import migrate_connection


revision = "musik_16"
down_revision = "musik_15"
branch_labels = None
depends_on = None


def upgrade() -> None:
    connection = op.get_bind()
    if connection.dialect.name == "sqlite":
        migrate_connection(connection.connection.driver_connection)
        return

    inspector = inspect(connection)
    tables = set(inspector.get_table_names())

    if "mcp_tokens" not in tables:
        op.create_table(
            "mcp_tokens",
            Column("id", Text, primary_key=True),
            Column("secret_hash", Text, nullable=False, unique=True),
            Column("user_id", Text, nullable=True),
            Column("profile_id", Text, nullable=False),
            Column("name", Text, nullable=False),
            Column("scopes", Text, nullable=False),
            Column("created_at", Text, nullable=False),
            Column("last_used_at", Text, nullable=True),
            Column("expires_at", Text, nullable=False),
            Column("revoked_at", Text, nullable=True),
            ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
            ForeignKeyConstraint(["profile_id"], ["profiles.id"]),
        )
    indexes = {index["name"] for index in inspect(connection).get_indexes("mcp_tokens")}
    if "idx_mcp_tokens_profile" not in indexes:
        op.create_index("idx_mcp_tokens_profile", "mcp_tokens", ["profile_id", "revoked_at", "expires_at"])
    if "idx_mcp_tokens_user" not in indexes:
        op.create_index("idx_mcp_tokens_user", "mcp_tokens", ["user_id", "revoked_at", "expires_at"])

    if "playback_devices" not in tables:
        op.create_table(
            "playback_devices",
            Column("profile_id", Text, nullable=False),
            Column("device_id", Text, nullable=False),
            Column("name", Text, nullable=False),
            Column("kind", Text, nullable=False, server_default=text("'web'")),
            Column("controllable", Integer, nullable=False, server_default=text("1")),
            Column("capabilities_json", Text, nullable=False, server_default=text("'[]'")),
            Column("created_at", Text, nullable=False),
            Column("last_seen_at", Text, nullable=False),
            PrimaryKeyConstraint("profile_id", "device_id"),
            ForeignKeyConstraint(["profile_id"], ["profiles.id"]),
        )
    indexes = {index["name"] for index in inspect(connection).get_indexes("playback_devices")}
    if "idx_playback_devices_seen" not in indexes:
        op.create_index("idx_playback_devices_seen", "playback_devices", ["profile_id", "last_seen_at"])

    if "device_commands" not in tables:
        op.create_table(
            "device_commands",
            Column("id", Text, primary_key=True),
            Column("profile_id", Text, nullable=False),
            Column("device_id", Text, nullable=False),
            Column("action", Text, nullable=False),
            Column("payload_json", Text, nullable=False, server_default=text("'{}'")),
            Column("status", Text, nullable=False, server_default=text("'queued'")),
            Column("attempts", Integer, nullable=False, server_default=text("0")),
            Column("created_at", Text, nullable=False),
            Column("delivered_at", Text, nullable=True),
            Column("acked_at", Text, nullable=True),
            Column("expires_at", Text, nullable=False),
            Column("error", Text, nullable=True),
            Column("result_json", Text, nullable=True),
            ForeignKeyConstraint(["profile_id"], ["profiles.id"]),
            ForeignKeyConstraint(
                ["profile_id", "device_id"],
                ["playback_devices.profile_id", "playback_devices.device_id"],
                ondelete="CASCADE",
            ),
        )
    indexes = {index["name"] for index in inspect(connection).get_indexes("device_commands")}
    if "idx_device_commands_poll" not in indexes:
        op.create_index(
            "idx_device_commands_poll", "device_commands",
            ["profile_id", "device_id", "status", "created_at"],
        )
    if "idx_device_commands_expires" not in indexes:
        op.create_index("idx_device_commands_expires", "device_commands", ["expires_at"])

    columns = {column["name"] for column in inspect(connection).get_columns("playback_state")}
    if "device_id" not in columns:
        op.add_column("playback_state", Column("device_id", Text, nullable=False, server_default=text("''")))


def downgrade() -> None:
    raise RuntimeError("musik data migrations are forward-only; restore a verified backup to roll back")

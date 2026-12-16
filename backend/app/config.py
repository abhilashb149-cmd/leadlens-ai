"""Runtime settings from environment variables (12-factor). No secrets in code."""
import os
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Settings:
    database_url: str = field(default_factory=lambda: os.getenv(
        "LEADLENS_DATABASE_URL", "postgresql+psycopg://leadlens:leadlens@localhost:5432/leadlens"))
    jwt_secret: str = field(default_factory=lambda: os.getenv("LEADLENS_JWT_SECRET", ""))
    jwt_ttl_minutes: int = field(default_factory=lambda: int(os.getenv("LEADLENS_JWT_TTL_MINUTES", "480")))
    upload_dir: str = field(default_factory=lambda: os.getenv("LEADLENS_UPLOAD_DIR", "./data/uploads"))
    max_upload_mb: int = field(default_factory=lambda: int(os.getenv("LEADLENS_MAX_UPLOAD_MB", "25")))
    # Fernet-style key for encrypting future integration credentials (never sent to the frontend)
    secret_box_key: str = field(default_factory=lambda: os.getenv("LEADLENS_SECRET_BOX_KEY", ""))
    cors_origins: str = field(default_factory=lambda: os.getenv("LEADLENS_CORS_ORIGINS", "http://localhost:5173"))
    env: str = field(default_factory=lambda: os.getenv("LEADLENS_ENV", "development"))

    def validate(self) -> None:
        if self.env == "production" and len(self.jwt_secret) < 32:
            raise RuntimeError("LEADLENS_JWT_SECRET must be set (>=32 chars) in production")

    @property
    def effective_jwt_secret(self) -> str:
        return self.jwt_secret or "dev-only-insecure-secret-change-me-0000000000"


settings = Settings()

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="LEDGER_", env_file=".env", extra="ignore", env_ignore_empty=True
    )
    database_url: str = Field(default="sqlite:///./data/ledger.db", repr=False)
    host: str = "127.0.0.1"
    port: int = 8765
    require_expiring_credentials: bool = False
    team_deployment: bool = False
    # Older launchers still read and update this flag. Registration is always open.
    allow_self_registration: bool | None = True
    model_endpoint_allowlist: tuple[str, ...] = ()
    openalex_api_key: str = Field(default="", repr=False)
    github_token: str = Field(default="", repr=False)
    semantic_scholar_api_key: str = Field(default="", repr=False)
    brave_api_key: str = Field(default="", repr=False)
    snapshot_dir: str = "data/source-snapshots"
    source_config_dir: str = "data/source-config"
    llm_base_url: str = ""
    llm_api_key: str = Field(default="", repr=False)
    llm_model: str = ""
    llm_input_usd_per_million: float | None = Field(default=None, ge=0)
    llm_output_usd_per_million: float | None = Field(default=None, ge=0)
    model_config_dir: str = "data/model-config"

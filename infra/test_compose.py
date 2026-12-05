def test_compose_has_required_services():
    import yaml
    doc = yaml.safe_load(open("docker-compose.yml"))
    assert set(["api","nats","db"]) <= set(doc["services"].keys())
    assert doc["services"]["nats"]["image"].startswith("nats:")


def test_nats_credentials_come_from_env_not_repo():
    import glob, subprocess
    tracked = subprocess.run(
        ["git", "ls-files", "nats/"], capture_output=True, text=True, check=True
    ).stdout.split()
    for path in tracked:
        if path.endswith(".template") or path.endswith(".sh"):
            continue
        body = open(path).read()
        assert "changeme" not in body, f"credential literal in tracked {path}"
        assert "NATS_PASSWORD" not in body or "${NATS_PASSWORD}" in body, (
            f"possible credential literal in tracked {path}"
        )
    template = open("nats/nats.conf.template").read()
    assert "${NATS_USER}" in template
    assert "${NATS_PASSWORD}" in template
    assert "changeme" not in template


def test_db_port_not_publicly_exposed():
    import yaml
    doc = yaml.safe_load(open("docker-compose.yml"))
    ports = doc["services"]["db"].get("ports", [])
    assert ports, "db must publish its port for local dev"
    for entry in ports:
        spec = str(entry.get("published", entry) if isinstance(entry, dict) else entry)
        assert spec.startswith("127.0.0.1:"), f"db port publicly exposed: {entry}"

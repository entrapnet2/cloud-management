def test_compose_has_required_services():
    import yaml
    doc = yaml.safe_load(open("docker-compose.yml"))
    assert set(["api","db"]) <= set(doc["services"].keys())


def test_compose_has_no_nats():
    import yaml
    doc = yaml.safe_load(open("docker-compose.yml"))
    assert "nats" not in doc["services"]
    assert "webpubsub" not in doc["services"]  # managed, nothing to run


# nats/ was deleted on the Web PubSub cutover (Task 5): there is no
# NATS config left to audit for credential literals.

def test_db_port_not_publicly_exposed():
    import yaml
    doc = yaml.safe_load(open("docker-compose.yml"))
    ports = doc["services"]["db"].get("ports", [])
    assert ports, "db must publish its port for local dev"
    for entry in ports:
        spec = str(entry.get("published", entry) if isinstance(entry, dict) else entry)
        assert spec.startswith("127.0.0.1:"), f"db port publicly exposed: {entry}"

def test_compose_has_required_services():
    import yaml
    doc = yaml.safe_load(open("docker-compose.yml"))
    assert set(["api","nats","db"]) <= set(doc["services"].keys())
    assert doc["services"]["nats"]["image"].startswith("nats:")

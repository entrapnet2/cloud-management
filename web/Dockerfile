# Portal web slot (v1 stub).
#
# The Angular client (login/list/power/connect in web/src/app/*) plus the
# Guacamole canvas follow up here. Until that lands, this image serves a
# static placeholder so `docker compose up` brings up the full stack shape
# (web/api/nats/db/guacd) and the reverse-proxy TLS story in
# docs/security-tls.md has a concrete forward target.
FROM nginx:alpine
COPY public/ /usr/share/nginx/html/
EXPOSE 80

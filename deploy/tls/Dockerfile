# Keep the upstream version/digest fixed; listen on unprivileged port 8443.
FROM caddy@sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f
USER root
# The upstream executable's file capability conflicts with cap_drop: [ALL].
RUN setcap -r /usr/bin/caddy && test -z "$(getcap /usr/bin/caddy)"
USER 1000:1000

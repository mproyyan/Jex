FROM lscr.io/linuxserver/chromium:latest

RUN apt-get update && apt-get install -y --no-install-recommends \
    nodejs \
    xdotool \
    xclip \
    x11-utils \
    xauth \
    wmctrl \
  && rm -rf /var/lib/apt/lists/*

COPY automation-service /opt/upwork-automation
COPY docker/start-automation.sh /opt/upwork-automation/start-automation.sh
RUN chmod +x /opt/upwork-automation/start-automation.sh

# LinuxServer s6-overlay custom service (runs as user abc)
RUN mkdir -p /custom-services.d && \
  printf '%s\n' \
    '#!/usr/bin/with-contenv bash' \
    'exec s6-setuidgid abc /opt/upwork-automation/start-automation.sh' \
    > /custom-services.d/upwork-automation && \
  chmod +x /custom-services.d/upwork-automation

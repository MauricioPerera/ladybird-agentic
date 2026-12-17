#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
if test ! -e /opt/ladybird-dependencies; then
  apt-get -o Acquire::Retries=3 update -qq
  apt-get -o Acquire::Retries=3 install -y --no-install-recommends nginx certbot python3-venv python3-requests python3-websockify novnc xvfb xauth x11-utils x11vnc dbus-x11 openssl ffmpeg libopengl0 libgl1 libegl1 libxkbcommon-x11-0 libxcb-cursor0 libxcb-icccm4 libxcb-keysyms1 libxcb-shape0 libxcb-xinerama0 libxcb-render-util0 libxcb-xkb1 libxcb-image0 libfontconfig1 fonts-dejavu-core fonts-liberation libpulse0 libnss3 libasound2t64 libxcomposite1 libxdamage1 libxrandr2 libxi6 libxtst6 libxss1 curl ca-certificates iproute2 tar gzip git xz-utils tigervnc-standalone-server tigervnc-tools openbox util-linux python3-pil python3-cryptography
  curl --fail --silent --show-error --retry 3 -o /tmp/node.txz https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-x64.tar.xz
  echo 'fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6  /tmp/node.txz'|sha256sum -c -
  tar xJf /tmp/node.txz --strip-components=1 -C /usr/local
  rm /tmp/node.txz
  python3 -m venv /opt/viewer
  /opt/viewer/bin/pip install --disable-pip-version-check -q -r /src/Tools/PrivateMcpDot/requirements-viewer.txt
  touch /opt/ladybird-dependencies
fi

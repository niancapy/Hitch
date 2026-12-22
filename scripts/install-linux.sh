#!/bin/sh
set -eu
umask 077

payload=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$#:${1-}" in
  0:) root="$HOME/.local/lib/hitch"; bin="$HOME/.local/bin" ;;
  2:--dir) root=${2:?Install directory required}; bin="$root/bin" ;;
  *) echo "Usage: sh install.sh [--dir PATH]" >&2; exit 2 ;;
esac
mkdir -p -- "$root" "$bin"
root=$(realpath -- "$root")
bin=$(realpath -- "$bin")
exec 9>"$root/.install.lock"
flock -w 45 9

for entry in server/hitch-server cli/hitch; do
  if [ ! -d "$payload/${entry%/*}" ]; then continue; fi
  command="$bin/${entry##*/}"
  if [ -L "$command" ] && [ "$(readlink "$command")" = "$root/$entry" ]; then continue; fi
  if [ -e "$command" ] || [ -L "$command" ]; then
    echo "Existing command at $command" >&2
    exit 1
  fi
done
if [ -d "$payload/cli" ] && [ -e "$root/cli" ] && [ ! -f "$root/cli/hitch" ]; then
  echo "Existing directory at $root/cli" >&2
  exit 1
fi

stage=$(mktemp -d "$root/.install-XXXXXXXX")
web="$root/server/apps/web/dist"
new_links=
installed_cli=false
installed_server=false
repaired_web=false
cleanup() {
  if [ "$?" -ne 0 ]; then
    if "$installed_cli"; then mv -T "$root/cli" "$stage/cli"; fi
    if [ -d "$stage/previous" ]; then mv -T "$stage/previous" "$root/cli"; fi
    for name in $new_links; do rm -f -- "$bin/$name"; done
    if "$repaired_web"; then mv -T "$web" "$stage/web"; fi
    if [ -d "$stage/previous-web" ]; then mv -T "$stage/previous-web" "$web"; fi
    if "$installed_server"; then mv -T "$root/server" "$stage/server"; fi
    if [ -d "$stage/previous-server" ]; then mv -T "$stage/previous-server" "$root/server"; fi
  fi
  rm -rf -- "$stage"
}
trap cleanup EXIT

link_command() {
  name=${1##*/}
  # The preflight already checked the target of any existing link.
  if [ ! -L "$bin/$name" ]; then
    ln -sT "$root/$1" "$bin/$name"
    new_links="$new_links $name"
  fi
}

check_node() {
  "$1" -e '
    if (Number(process.versions.node.split(".")[0]) < 26) {
      console.error("Hitch requires Node.js >= 26, found " + process.versions.node)
      process.exit(1)
    }
    const { DatabaseSync } = require("node:sqlite")
    new DatabaseSync(":memory:").close()
  ' 9>&- 2>"$stage/node-error" || {
    status=$?
    cat "$stage/node-error" >&2
    if grep -qF 'libatomic.so.1' "$stage/node-error"; then
      echo "Install the missing library (Debian/Ubuntu: libatomic1, Rocky/RHEL: libatomic)." >&2
    elif [ "$1" = "$root/server/node" ]; then
      echo "Run hitch-server stop and upgrade the Server package before installing the CLI." >&2
    fi
    exit "$status"
  }
}

if [ -d "$payload/cli" ]; then
  cp -R "$payload/cli" "$stage/cli"
  chmod 700 "$stage/cli/hitch"
fi
if [ -d "$root/server" ]; then
  if [ ! -x "$root/server/node" ] || [ ! -x "$root/server/hitch-server" ] || [ ! -f "$root/server/service.js" ] || [ ! -f "$root/server/packages/daemon/dist/cli.js" ]; then
    echo "Incomplete Hitch service in $root/server" >&2
    exit 1
  fi
fi
action=ensure
if [ -d "$stage/cli" ] && [ -d "$root/server" ]; then
  check_node "$root/server/node"
  if [ ! -s "$web/index.html" ]; then
    if [ ! -s "$payload/server/apps/web/dist/index.html" ]; then
      echo "Missing Web entry in installation package" >&2
      exit 1
    fi
    mkdir -p "$root/server/apps/web" "$stage/web"
    if [ -d "$web" ]; then cp -R "$web/." "$stage/web/"; fi
    cp -R --remove-destination "$payload/server/apps/web/dist/." "$stage/web/"
    if [ -d "$web" ]; then mv -T "$web" "$stage/previous-web"; fi
    mv -T "$stage/web" "$web"
    repaired_web=true
  fi
else
  cp -R "$payload/server" "$stage/server"
  chmod 700 "$stage/server/node" "$stage/server/hitch-server"
  check_node "$stage/server/node"
  if [ ! -d "$stage/cli" ]; then
    if [ ! -s "$stage/server/apps/web/dist/index.html" ] || [ ! -s "$stage/server/packages/daemon/dist/cli.js" ]; then
      echo "Missing Web or daemon entry in installation package" >&2
      exit 1
    fi
    state=$("$stage/server/node" "$stage/server/service.js" check-upgrade --json 9>&-)
    case "$state" in
      '{"status":"stopped"}') ;;
      *'"localPid":null'*)
        echo "External Hitch service is running. Stop it with its original service manager before upgrading." >&2
        exit 1 ;;
      *'"status":"ok"'*) echo "Hitch is running. Run hitch-server stop before upgrading." >&2; exit 1 ;;
      *) echo "Unexpected Hitch upgrade status" >&2; exit 1 ;;
    esac
    # Refuse to reuse a daemon that starts between the check and the directory swap.
    action=start
  fi
  if [ -d "$root/server" ]; then
    if [ -L "$root/server" ]; then echo "Cannot replace linked server directory: $root/server" >&2; exit 1; fi
    # New binaries win, but keep local additions and only fill missing vault assets.
    mv -T "$stage/server/vault" "$stage/starter"
    cp -an "$root/server/." "$stage/server/"
    if [ ! -L "$stage/server/vault" ]; then cp -RnT "$stage/starter" "$stage/server/vault"; fi
    mv -T "$root/server" "$stage/previous-server"
  fi
  mv -T "$stage/server" "$root/server"
  installed_server=true
fi
link_command server/hitch-server
if [ -d "$stage/cli" ]; then
  if [ -e "$root/cli" ]; then mv -T "$root/cli" "$stage/previous"; fi
  mv -T "$stage/cli" "$root/cli"
  installed_cli=true
  link_command cli/hitch
fi
"$root/server/hitch-server" "$action" 9>&-
echo "Hitch server: $bin/hitch-server"
if "$installed_cli"; then echo "Hitch CLI: $bin/hitch"; fi

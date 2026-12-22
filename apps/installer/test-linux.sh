#!/bin/sh
set -eu

work=$(mktemp -d)
root="$work/install here"
data="$work/user data"
cleanup() {
  if [ -s "$data/runtime/daemon.pid" ]; then run "$root/server/hitch-server" stop; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir "$work/cli" "$work/server"
tar -xzf dist/Hitch-CLI-linux-x64.tar.gz -C "$work/cli"
tar -xzf dist/Hitch-Server-linux-x64.tar.gz -C "$work/server"
test ! -e "$work/server/cli"
chmod +x "$work/server/server/node"
port=$("$work/server/server/node" -e '
  const listener = require("node:net").createServer().listen(0, "127.0.0.1", () => {
    console.log(listener.address().port)
    listener.close()
  })')
run() {
  env -i PATH="$PATH" HOME="$work" HITCH_PORT="$port" HITCH_DATA_DIR="$data" HITCH_MAIN_DRIVER=pi "$@"
}

run sh "$work/server/install.sh" --dir "$root"
test ! -e "$root/bin/hitch"
test -s "$data/runtime/daemon.pid"
cp "$data/runtime/daemon.pid" "$work/original.pid"
echo 'personal' > "$data/vault/user-note"
echo 'if (process.argv[2] === "check-upgrade") process.exit(73)' >> "$root/server/service.js"
cp "$root/server/service.js" "$work/previous.js"
echo 'custom registry' > "$root/server/vault/mcps.yaml"
ln -s "$data/vault/user-note" "$root/server/vault/user-link"
web="$root/server/apps/web/dist"
mv "$web" "$work/original-web"
mkdir "$web"
echo 'keep' > "$web/custom"

# A broken incoming runtime must fail before checking or replacing the running service.
mv "$work/server/server/node" "$work/incoming-node"
cat > "$work/server/server/node" <<'EOF'
#!/bin/sh
echo 'node: error while loading shared libraries: libatomic.so.1: missing' >&2
exit 127
EOF
status=0
run sh "$work/server/install.sh" --dir "$root" 2>"$work/loader-error" || status=$?
mv "$work/incoming-node" "$work/server/server/node"
test "$status" = 127
grep -q 'error while loading shared libraries: libatomic.so.1: missing' "$work/loader-error"
grep -q 'Debian/Ubuntu.*libatomic1' "$work/loader-error"
grep -q 'Rocky/RHEL.*libatomic' "$work/loader-error"
cmp "$work/original.pid" "$data/runtime/daemon.pid"
cmp "$work/previous.js" "$root/server/service.js"

# The CLI must probe the installed Node before repairing Web or installing its own files.
if run env NODE_OPTIONS=--no-experimental-sqlite sh "$work/cli/install.sh" --dir "$root" 2>"$work/no-sqlite"; then exit 1; fi
grep -q 'No such built-in module: node:sqlite' "$work/no-sqlite"
test ! -e "$web/index.html"
test ! -e "$root/cli"
cmp "$work/original.pid" "$data/runtime/daemon.pid"

mv "$root/server/node" "$root/server/real-node"
cat > "$root/server/node" <<'EOF'
#!/bin/sh
exec "$(dirname "$0")/real-node" -e "Object.defineProperty(process.versions, 'node', {value: '24.24.0'}); $2"
EOF
chmod +x "$root/server/node"
status=0
run sh "$work/cli/install.sh" --dir "$root" 2>"$work/old-node" || status=$?
mv "$root/server/real-node" "$root/server/node"
test "$status" != 0
grep -q 'Node.js >= 26.*24.24.0' "$work/old-node"
grep -q 'hitch-server stop.*Server package' "$work/old-node"
test ! -e "$web/index.html"
test ! -e "$root/cli"
cmp "$work/original.pid" "$data/runtime/daemon.pid"
cmp "$work/previous.js" "$root/server/service.js"

run sh "$work/cli/install.sh" --dir "$root"
cmp "$work/original.pid" "$data/runtime/daemon.pid"
cmp "$work/cli/server/apps/web/dist/index.html" "$web/index.html"
for asset in "$work/cli/server/apps/web/dist/assets/"*; do
  cmp "$asset" "$web/assets/${asset##*/}"
done
test "$(cat "$web/custom")" = 'keep'
test "$(run "$root/bin/hitch" tasks --json)" = '[]'

# Fail the CLI link after the server link was created, then retry with an existing server link.
mkdir "$work/mock"
cat > "$work/mock/ln" <<'EOF'
#!/bin/sh
for arg do
  case "$arg" in */bin/hitch) exit 71 ;; esac
done
command -p ln "$@"
EOF
chmod +x "$work/mock/ln"
echo 'previous' > "$root/cli/previous"
rm "$root/bin/hitch" "$root/bin/hitch-server" "$web/index.html"
for state in absent present; do
  if [ "$state" = present ]; then
    ln -s "$root/server/hitch-server" "$root/bin/hitch-server"
    echo 'existing web' > "$web/index.html"
  fi
  status=0
  run env PATH="$work/mock:$PATH" sh "$work/cli/install.sh" --dir "$root" || status=$?
  test "$status" = 71
  test "$(cat "$root/cli/previous")" = 'previous'
  test ! -L "$root/bin/hitch"
  if [ "$state" = present ]; then
    test "$(readlink "$root/bin/hitch-server")" = "$root/server/hitch-server"
    test "$(cat "$web/index.html")" = 'existing web'
  else
    test ! -L "$root/bin/hitch-server"
    test ! -e "$web/index.html"
  fi
  test "$(cat "$web/custom")" = 'keep'
  cmp "$work/original.pid" "$data/runtime/daemon.pid"
done
run sh "$work/cli/install.sh" --dir "$root"
test "$(cat "$web/index.html")" = 'existing web'
cmp "$work/previous.js" "$root/server/service.js"
test "$(run "$root/bin/hitch" tasks --json)" = '[]'

# Only the incoming helper supports the upgrade check. Both owners must stop their own daemon.
if run sh "$work/server/install.sh" --dir "$root" > "$work/running" 2>&1; then exit 1; fi
grep -q 'hitch-server stop' "$work/running"
for target in "$root" "$work/other install"; do
  if run env HITCH_DATA_DIR="$work/external" sh "$work/server/install.sh" --dir "$target" > "$work/running" 2>&1; then exit 1; fi
  grep -q 'original service manager' "$work/running"
done
test ! -e "$work/other install/server"
run env HITCH_DATA_DIR="$work/external" sh "$work/cli/install.sh" --dir "$root"
test ! -e "$work/external/runtime/daemon.pid"
cmp "$work/original.pid" "$data/runtime/daemon.pid"
cmp "$work/previous.js" "$root/server/service.js"
run "$root/bin/hitch-server" stop

# A failed upgrade must put back the old server, Web files and command links.
cp "$work/server/server/hitch-server" "$work/launcher"
printf '#!/bin/sh\nexit 72\n' > "$work/server/server/hitch-server"
status=0
run sh "$work/server/install.sh" --dir "$root" || status=$?
test "$status" = 72
cmp "$work/previous.js" "$root/server/service.js"
cmp "$work/launcher" "$root/server/hitch-server"
test "$(cat "$web/index.html")" = 'existing web'
test "$(readlink "$root/bin/hitch-server")" = "$root/server/hitch-server"
test ! -e "$data/runtime/daemon.pid"

cp "$work/launcher" "$work/server/server/hitch-server"
run sh "$work/server/install.sh" --dir "$root"
cmp "$work/server/server/service.js" "$root/server/service.js"
cmp "$work/server/server/apps/web/dist/index.html" "$web/index.html"
test "$(cat "$web/custom")" = 'keep'
test "$(cat "$root/server/vault/mcps.yaml")" = 'custom registry'
test "$(readlink "$root/server/vault/user-link")" = "$data/vault/user-note"
test "$(cat "$data/vault/user-note")" = 'personal'
test "$(readlink "$root/bin/hitch")" = "$root/cli/hitch"
test -s "$data/runtime/daemon.pid"
test "$(run "$root/bin/hitch" tasks --json)" = '[]'
test "$(run "$root/bin/hitch" board --json)" = '[]'
test "$(run "$root/bin/hitch" bots --json)" = '[]'
run "$root/bin/hitch-server" stop

root="$work/clean CLI"
run sh "$work/cli/install.sh" --dir "$root"
test -s "$data/runtime/daemon.pid"
test "$(cat "$data/vault/user-note")" = 'personal'
run "$root/bin/hitch" doctor --json >/dev/null
echo 'Linux server and CLI installation checks passed'

#!/bin/sh
set -u

cd "$(git rev-parse --show-toplevel)" || exit 2
dir=verify/api-retry
jar="${XDG_CACHE_HOME:-$HOME/.cache}/mcp-taiga/tla2tools-1.7.4.jar"
sha=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88

if ! printf '%s  %s\n' "$sha" "$jar" | sha256sum -c --status 2>/dev/null; then
  mkdir -p "$(dirname "$jar")"
  curl -sSfL -o "$jar" https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar || exit 2
  printf '%s  %s\n' "$sha" "$jar" | sha256sum -c --status || { echo "tla2tools.jar checksum mismatch"; exit 2; }
fi

node "$dir/coverage.mjs"
coverage=$?

tmp=$(mktemp -d)
status=0

mutant() {
  mkdir -p "$tmp/$1"
  sed "$2" "$dir/ApiRetry.tla" > "$tmp/$1/ApiRetry.tla"
  cmp -s "$dir/ApiRetry.tla" "$tmp/$1/ApiRetry.tla" && { echo "mutant $1 changed nothing"; status=1; }
  cp "$dir/$3.cfg" "$tmp/$1/base.cfg"
}

mutant no-throttle-decrement 's/@ - 1\]/@]/' single
mutant retry-401-forever 's/(tok \/= 0 \/\\ ~final\[r\])/tok \/= 0/' single
mutant ignore-cached-token 's/IF tok \/= 0$/IF FALSE/' single
mutant unbounded-429-loop 's/sends\x27 = \[sends EXCEPT !\[r\] = @ + 1\]/sends\x27 = sends/; s/@ - 1\]/@]/; s/sleeps\x27 = \[sleeps EXCEPT !\[r\] = @ + 1\]/sleeps\x27 = sleeps/' single

rules="
single INVARIANT SendsBounded holds
single INVARIANT SleepsBounded holds
single INVARIANT LoginsBounded holds
single INVARIANT NoSpurious401 holds
single INVARIANT FreshTokenKept holds
single PROPERTY Terminates holds
pair INVARIANT SendsBounded holds
pair INVARIANT SleepsBounded holds
pair INVARIANT LoginsBounded holds
pair INVARIANT NoSpurious401 violated
pair INVARIANT FreshTokenKept violated
pair PROPERTY Terminates holds
pairfixed INVARIANT SendsBounded holds
pairfixed INVARIANT SleepsBounded holds
pairfixed INVARIANT LoginsBounded holds
pairfixed INVARIANT NoSpurious401 holds
pairfixed INVARIANT FreshTokenKept holds
pairfixed PROPERTY Terminates holds
no-throttle-decrement INVARIANT SendsBounded violated
no-throttle-decrement INVARIANT SleepsBounded violated
retry-401-forever INVARIANT SendsBounded violated
ignore-cached-token INVARIANT LoginsBounded violated
unbounded-429-loop PROPERTY Terminates violated
"

while read -r scenario kind name expected; do
  [ -n "$scenario" ] || continue
  (
    if [ -d "$tmp/$scenario" ]; then spec="$tmp/$scenario/ApiRetry.tla"; base="$tmp/$scenario/base.cfg"; else spec="$dir/ApiRetry.tla"; base="$dir/$scenario.cfg"; fi
    cfg="$tmp/$scenario.$name.cfg"
    [ -d "$tmp/$scenario" ] && cfg="$tmp/$scenario/$name.cfg"
    sed "\$a $kind $name" "$base" > "$cfg"
    java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -cleanup -metadir "$tmp/meta-$scenario-$name" \
      -config "$cfg" "$spec" > "$tmp/$scenario.$name.out" 2>&1
  ) &
done <<EOF
$rules
EOF
wait

while read -r scenario kind name expected; do
  [ -n "$scenario" ] || continue
  out="$tmp/$scenario.$name.out"

  if grep -q "Invariant $name is violated\|Temporal properties were violated" "$out"; then result=violated
  elif grep -q "Model checking completed. No error has been found" "$out"; then result=holds
  else result=error
  fi

  known=""
  case "$scenario" in pair) [ "$result" = violated ] && known=" (known finding)" ;; esac
  [ -d "$tmp/$scenario" ] && [ "$result" = violated ] && known=" (broken variant caught)"

  if [ "$result" = "$expected" ]; then
    echo "$result  $scenario $name$known"
  else
    echo "$result  $scenario $name  (expected $expected)"
    sed -n '/Error:/,/states generated/p' "$out" | head -60
    status=1
  fi
done <<EOF
$rules
EOF

rm -rf "$tmp"
[ "$coverage" -ne 0 ] && status=1
exit "$status"

export SCENARIOS=member-stage
# Signed-in scenarios in Vesktop with the real relay and voice service. SCENARIOS says which.
T=$RUNNER_TEMP; r=0
(npm ci --ignore-scripts --no-audit --no-fund; npm ci --prefix services/identity --ignore-scripts --no-audit --no-fund) > /tmp/p1.log 2>&1 & a=$!
(mix deps.get --check-locked; cd services/elixir/gateway; mix deps.get --check-locked; MIX_ENV=dev mix compile) > /tmp/p2.log 2>&1 & b=$!
(sudo apt-get update -qq; sudo apt-get install -y -qq --no-install-recommends xvfb libnss3-tools libgtk-3-0t64 libasound2t64 libgbm1 openbox xterm nftables iproute2 pkg-config libssl-dev libevent-dev libsystemd-dev; deploy/coturn/build.sh $T/coturn) > /tmp/p3.log 2>&1 & c=$!
(cd tools/client-harness; npm ci --ignore-scripts --no-audit --no-fund; npm run setup) > /tmp/p4.log 2>&1 & d=$!
(cargo build --locked --manifest-path services/storage-mongo/Cargo.toml; cargo build --locked --manifest-path services/sfu/Cargo.toml) > /tmp/p5.log 2>&1 & e=$!
wait $a $b $c $d $e; for f in 1 2 3 4 5; do tail -1 /tmp/p$f.log | cut -c1-200; done
sudo sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=0
export INTERCORD_TEST_TURNSERVER=$T/coturn/turnserver
for s in $SCENARIOS; do
  (cd tools/client-harness; npm run check:member -- --only $s > /tmp/$s.log 2>&1); if grep -q "^1 passed, 0 failed" /tmp/$s.log; then echo "SCENARIO $s ok"; else r=1; echo "SCENARIO $s FAILED"; fi
  grep -vE "Compiling|Download|^$" /tmp/$s.log | tail -40 | cut -c1-1500
done
if [ -n "${TESTS:-}" ]; then cargo test --locked --manifest-path services/storage-mongo/Cargo.toml --test port -- --ignored $TESTS > /tmp/port.log 2>&1 || r=1; grep -E "^test result|FAILED|panicked" -A10 /tmp/port.log | head -80; fi
for f in $(find $HOME -path '*results*' -name 'member-stage*.png' -not -path '*/node_modules/*' 2>/dev/null); do python3 - $f <<'PY'
import base64,sys
t=base64.b64encode(open(sys.argv[1],'rb').read()).decode(); n=sys.argv[1].split('/')[-1]
for i in range(0,len(t),3000): print('SHOT',n,t[i:i+3000])
PY
done
echo "result $r"; exit $r

#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
helper=(python3 -B "$here/scenario.py")
usage='Usage: run.sh --scenario FILE [--trailcam PATH.tgz|URL|npm:VERSION] [--file PATH]... [--out DIR] [--keep] [--dry-run]'
fail() { printf 'vm-test: %s\n' "$*" >&2; exit 1; }

scenario='' source=npm:latest out='' keep=no dry=no files=()
while (( $# )); do
    case $1 in
        --scenario|--trailcam|--out|--file)
            [[ -n ${2:-} && $2 != --* ]] || fail "$1 needs a value"
            case $1 in
                --scenario) scenario=$2 ;;
                --trailcam) source=$2 ;;
                --out) out=$2 ;;
                --file) [[ -f $2 ]] || fail "--file: no such file: $2"; files+=("$2") ;;
            esac
            shift ;;
        --keep) keep=yes ;;
        --dry-run) dry=yes ;;
        -h|--help) printf '%s\n' "$usage"; exit 0 ;;
        *) fail "unknown argument: $1" ;;
    esac
    shift
done
[[ -n $scenario ]] || fail "$usage"
# Read through a pipe with an explicit child status check; mapfile alone would
# succeed even if the parser failed before producing its records.
exec {parse_fd}< <("${helper[@]}" parse "$scenario" "$here/images.conf" "$source")
parse_pid=$!
mapfile -d '' -t data <&"$parse_fd"
exec {parse_fd}<&-
wait "$parse_pid" || exit 1
name=${data[0]} image=${data[1]} tpm=${data[2]} guest_shell=${data[3]} guest_umask=${data[4]}
ollama=${data[5]} upgrade=${data[6]} preinstall=${data[7]}
image_url=${data[8]} sums_url=${data[9]} algorithm=${data[10]} source_kind=${data[11]} source_value=${data[12]}
cache=${XDG_CACHE_HOME:-$HOME/.cache}/trailcam-vm-test
[[ $cache = /* ]] || cache=$PWD/$cache
out=${out:-./vm-test-out/$name-$(date -u +%Y%m%dT%H%M%SZ)}
[[ $out = /* ]] || out=$PWD/$out
base=$cache/$image/${image_url##*/}
work='' port='' swtpm_pid='' fake_pid='' staging=''

qemu_plan() {
    qemu=(qemu-system-x86_64 -enable-kvm -cpu host -m 4096 -smp 2 -nographic -serial "file:$work/serial.log"
        -monitor none -parallel none -daemonize -pidfile "$work/qemu.pid"
        -drive "file=$work/disk.qcow2,if=virtio,format=qcow2" -cdrom "$work/seed.iso"
        -netdev "user,id=net,hostfwd=tcp:127.0.0.1:$port-:22" -device 'virtio-net-pci,netdev=net')
    if [[ $tpm = yes ]]; then
        swtpm=(swtpm socket --tpm2 --tpmstate "dir=$work/tpm" --ctrl "type=unixio,path=$work/tpm.sock")
        qemu+=(-chardev "socket,id=chrtpm,path=$work/tpm.sock" -tpmdev 'emulator,id=tpm0,chardev=chrtpm'
            -device 'tpm-tis,tpmdev=tpm0')
    fi
}
print_command() { printf '%s' "$1"; shift; printf ' %s' "$@"; printf '\n'; }
if [[ $dry = yes ]]; then
    work='<workdir>' port='<free-local-port>'
    qemu_plan
    "${helper[@]}" plan "$scenario" "$source" "$source_kind" "$source_value" "$cache" \
        "$image_url" "$sums_url" "$algorithm" "$out" "$work"
    for f in "${files[@]}"; do printf 'copy %s to the guest as ~/%s\n' "$f" "${f##*/}"; done
    print_command qemu-img create -f qcow2 -b "$base" -F qcow2 "$work/disk.qcow2"
    print_command qemu-img resize "$work/disk.qcow2" 20G
    print_command ssh-keygen -t ed25519 -N "''" -f "$work/id_ed25519"
    printf '%s\n' 'Seed: cloud-localds or genisoimage/xorriso/mkisofs with cidata'
    if [[ $tpm = yes ]]; then print_command "${swtpm[@]}"; fi
    print_command "${qemu[@]}"
    printf '%s\n' 'SSH: wait up to 300s, wait for cloud-init, prepare the guest, then capture tmux session t after each step.'
    exit 0
fi

require() { command -v "$1" >/dev/null || fail "$1 is required"; }
[[ $tpm != yes ]] || require swtpm
for tool in qemu-img qemu-system-x86_64 ssh scp ssh-keygen curl "${algorithm}sum" timeout flock; do require "$tool"; done
for iso_tool in cloud-localds genisoimage xorriso mkisofs; do
    if command -v "$iso_tool" >/dev/null; then break; fi
done
command -v "$iso_tool" >/dev/null || fail 'need cloud-localds, genisoimage, xorriso, or mkisofs'
[[ $source_kind != file || -f $source_value ]] || fail "tarball not found: $source_value"

# shellcheck disable=SC2317 # Invoked by the EXIT trap.
cleanup() {
    if [[ -n $staging ]]; then rm -rf -- "$staging"; fi
    if [[ $keep = yes ]]; then
        printf 'Kept work dir: %s\n' "$work" >&2
        if [[ -s $work/qemu.pid ]]; then printf 'QEMU PID: %s (SSH port %s)\n' "$(<"$work/qemu.pid")" "$port" >&2; fi
        if [[ -n $swtpm_pid ]]; then printf 'swtpm PID: %s\n' "$swtpm_pid" >&2; fi
        if [[ -n $fake_pid ]]; then printf 'Fake Ollama PID: %s\n' "$fake_pid" >&2; fi
    else
        if [[ -s $work/qemu.pid ]]; then kill "$(<"$work/qemu.pid")" 2>/dev/null || true; fi
        if [[ -n $swtpm_pid ]]; then kill "$swtpm_pid" 2>/dev/null || true; fi
        if [[ -n $fake_pid ]]; then kill "$fake_pid" 2>/dev/null || true; fi
        rm -rf -- "$work"
    fi
}
mkdir -p -- "$out" "$cache/$image"
work=$(mktemp -d "${TMPDIR:-/tmp}/trailcam-vm-test.XXXXXXXX")
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export TMPDIR=$work

expected_digest() {
    local digest marker file
    while read -r digest marker; do
        file=${marker#\*}
        file=${file#./}
        if [[ $file = "${base##*/}" ]]; then
            printf '%s\n' "$digest"
            return
        fi
    done < "$1"
    return 1
}
verify_image() {
    local digest hash
    digest=$(expected_digest "$2") && hash=$("${algorithm}sum" < "$1") && [[ ${hash%% *} = "$digest" ]]
}
sums=$cache/$image/${sums_url##*/}
exec {cache_lock}> "$cache/$image/.lock"
flock "$cache_lock"
if [[ ! -f $base || ! -f $sums ]] || ! verify_image "$base" "$sums"; then
    staging=$(mktemp -d "$cache/$image/.download.XXXXXXXX")
    curl -q -fLsS -- "$sums_url" > "$staging/sums"
    curl -q -fLsS -- "$image_url" > "$staging/base"
    verify_image "$staging/base" "$staging/sums" || fail "checksum verification failed for $image_url"
    mv -f -- "$staging/base" "$base"
    mv -f -- "$staging/sums" "$sums"
    rmdir -- "$staging"
    staging=
fi
exec {cache_lock}>&-

qemu-img create -f qcow2 -b "$base" -F qcow2 "$work/disk.qcow2"
qemu-img resize "$work/disk.qcow2" 20G
ssh-keygen -q -t ed25519 -N '' -f "$work/id_ed25519"
"${helper[@]}" seed "$scenario" "$work/id_ed25519.pub" > "$work/user-data"
printf 'instance-id: trailcam-vm-test\nlocal-hostname: trailcam-vm-test\n' > "$work/meta-data"
case $iso_tool in
    cloud-localds) cloud-localds "$work/seed.iso" "$work/user-data" "$work/meta-data" ;;
    *)
        iso=("$iso_tool")
        if [[ $iso_tool = xorriso ]]; then iso+=(-as mkisofs); fi
        (cd -- "$work" && "${iso[@]}" -output seed.iso -volid cidata -joliet -rock user-data meta-data) ;;
esac

port=$("${helper[@]}" port)
qemu_plan
if [[ $tpm = yes ]]; then
    mkdir -- "$work/tpm"
    "${swtpm[@]}" > "$work/swtpm.log" 2>&1 &
    swtpm_pid=$!
fi
ollama_url=
if [[ $ollama != none ]]; then
    "${helper[@]}" fake-source > "$work/fake-ollama.py"
    if [[ $ollama = fake-remote ]]; then
        python3 -B "$work/fake-ollama.py" 0 "$work/ollama.port" > "$work/ollama.log" 2>&1 &
        fake_pid=$!
    else
        ollama_url=http://127.0.0.1:11434
    fi
fi
# Allow the background services to bind; these waits don't repeat a launch.
ready_deadline=$((SECONDS + 5))
while [[ $tpm = yes && ! -S $work/tpm.sock || $ollama = fake-remote && ! -s $work/ollama.port ]]; do
    (( SECONDS < ready_deadline )) || fail "swtpm or fake Ollama did not start (see $work logs with --keep)"
    sleep 0.1
done
if [[ $ollama = fake-remote ]]; then ollama_url=http://10.0.2.2:$(<"$work/ollama.port"); fi
"${qemu[@]}"

ssh_opts=(-F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -i "$work/id_ed25519"
    -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=$work/known_hosts"
    -o GlobalKnownHostsFile=/dev/null -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=2)
guest=tester@127.0.0.1
ssh_args=("${ssh_opts[@]}" -p "$port" "$guest")
remote() {
    # shellcheck disable=SC2029 # Callers supply a quoted guest command string.
    ssh "${ssh_args[@]}" "$@"
}
copy() { scp -q "${ssh_opts[@]}" -P "$port" "$1" "$guest:$2"; }
ssh_deadline=$((SECONDS + 300))
until
    remaining=$((ssh_deadline - SECONDS))
    (( remaining > 0 )) || fail "SSH did not become ready within 300s: $(<"$work/ssh.log")"
    timeout "${remaining}s" ssh "${ssh_args[@]}" true </dev/null > "$work/ssh.log" 2>&1
do
    sleep 0.5
done
# Exit 2 is "done with recoverable errors" (e.g. a deprecated key warning).
ci_status=0
timeout 300s ssh "${ssh_args[@]}" 'cloud-init status --wait' </dev/null || ci_status=$?
(( ci_status == 0 || ci_status == 2 )) || fail "guest cloud-init did not complete successfully (exit $ci_status)"

case $source_kind in
    file) copy "$source_value" trailcam-build.tgz; spec=./trailcam-build.tgz ;;
    url)
        # POSIX single quotes work for both guest login shells.
        quoted=${source_value//\'/\'\\\'\'}
        remote "curl -fLsS -o trailcam-build.tgz -- '$quoted'"; spec=./trailcam-build.tgz ;;
    npm) spec=$source_value ;;
esac
if [[ $ollama = fake-local ]]; then copy "$work/fake-ollama.py" .vm-test-fake-ollama.py; fi
for f in "${files[@]}"; do copy "$f" "${f##*/}"; done
# Config is generated from validated tokens; all guest actions go through the
# same user and PATH, without changing the host's shell or npm configuration.
remote "bash -s -- '$guest_shell' '$guest_umask' '$ollama' '$ollama_url' '$upgrade' '$spec' '$preinstall'" <<'GUEST'
set -euo pipefail
shell=$1 mask=$2 ollama=$3 url=$4 upgrade=$5 spec=$6 preinstall=$7
if [[ $ollama = fake-local ]]; then
    cp -- .vm-test-fake-ollama.py /tmp/fake-ollama.py
    nohup python3 /tmp/fake-ollama.py 11434 /tmp/fake-ollama.port > /tmp/fake-ollama.log 2>&1 </dev/null &
fi
if [[ $ollama != none ]]; then
    timeout 15s bash -c 'until curl -fsS --max-time 1 "$1/api/version" >/dev/null 2>&1; do sleep 0.2; done' _ "$url"
    export OLLAMA_BASE_URL=$url
fi
export npm_config_prefix=$HOME/.npm-global PATH=$HOME/.npm-global/bin:$HOME/.bun/bin:$PATH
export TRAILCAM_SPEC=$spec
umask "$mask"
# Preinstalls may need Bun too. Shipped install steps reuse it if present.
if [[ -n $preinstall || -n $upgrade ]]; then
    curl -fsSL https://bun.sh/install | bash
    if [[ -n $preinstall ]]; then
        read -r -a packages <<< "$preinstall"
        npm install -g "${packages[@]}"
    fi
    if [[ -n $upgrade ]]; then
        npm install -g "trailcam@$upgrade"
        # The historical unscoped package and a scoped tarball claim the same bin.
        export npm_config_force=true
    fi
fi
cat > .vm-test-run <<'RUN'
#!/usr/bin/env bash
bash "$HOME/.vm-test-step" > "$HOME/.vm-test-output" 2>&1
status=$?
cat "$HOME/.vm-test-output"
printf '%s\n' "$status" > "$HOME/.vm-test-status.new"
mv -- "$HOME/.vm-test-status.new" "$HOME/.vm-test-status"
exit "$status"
RUN
chmod +x .vm-test-run
# The account's login shell is set by cloud-init. Don't rerun login profiles
# in the pane: /etc/profile can replace the npm/Bun PATH set above.
tmux new-session -d -s t -x 120 -y 36 -c "$HOME" "/bin/$shell -i"
GUEST

send_text() {
    # Hex is lossless for shell syntax, including quotes and pipes. tmux -H
    # injects bytes instead of interpreting a token as a key or command.
    remote 'tmux send-keys -t t -H '"$(printf '%s' "$1" | od -An -v -tx1 | tr '\n' ' ')"' 0d'
}
wait_remote() {
    local deadline=$1 command=$2
    timeout "$deadline" ssh "${ssh_args[@]}" "$command"
}
step_run() {
    local command=$1 code=$2 regex=$3 status
    # Only this polling subprocess is retried; the shell command runs once.
    printf '%s\n' "$command" > "$work/step"
    remote 'rm -f -- .vm-test-status' && copy "$work/step" .vm-test-step &&
        send_text 'clear; ~/.vm-test-run' || return 1
    status=$(wait_remote 600s 'while [ ! -s .vm-test-status ]; do sleep 0.2; done; cat .vm-test-status') || return 1
    printf -v run_status '%s' "$status"
    if [[ -n $regex ]]; then
        remote 'cat .vm-test-output' > "$work/step-output" &&
            "${helper[@]}" match "$regex" "$work/step-output" || return 1
    fi
    [[ $status = "$code" ]]
}
step_tmux() {
    local command=$1 regex=$2 seconds=$3 deadline
    send_text "clear; $command" || return 1
    [[ -n $regex ]] || return 0
    deadline=$((SECONDS + seconds))
    while (( SECONDS < deadline )); do
        wait_remote "$((deadline - SECONDS))s" 'tmux capture-pane -p -t t' > "$work/pane" || return 1
        if "${helper[@]}" match "$regex" "$work/pane"; then return 0; fi
        sleep 0.25
    done
    return 1
}

rows=$work/rows
: > "$rows"
chromium=$HOME/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell
failed=0
for ((i=13, n=1; i<${#data[@]}; i+=8, n++)); do
    step=${data[i]} kind=${data[i+1]} command=${data[i+2]} code=${data[i+3]} regex=${data[i+4]}
    wait_for=${data[i+5]} seconds=${data[i+6]} expectation=${data[i+7]}
    run_status='' result=PASS
    printf 'Step %02d: %s\n' "$n" "$step" >&2
    case $kind in
        run) step_run "$command" "$code" "$regex" || result=FAIL ;;
        tmux) step_tmux "$command" "$wait_for" "$seconds" || result=FAIL ;;
        keys) if remote "tmux send-keys -t t $command"; then sleep 2; else result=FAIL; fi ;;
    esac
    if [[ $result = FAIL && -n $run_status ]]; then printf '  Guest exit: %s\n' "$run_status" >&2; fi
    printf -v stem '%02d-%s' "$n" "$step"
    if remote 'tmux capture-pane -p -e -t t' > "$out/$stem.ans"; then
        screen="$stem.ans (png skipped)"
        if [[ -x $chromium ]]; then
            if XDG_CONFIG_HOME="$work/config" XDG_CACHE_HOME="$work/cache" XDG_STATE_HOME="$work/state" \
                XDG_DATA_HOME="$work/data" CHROME_CONFIG_HOME="$work/config" CHROME_USER_DATA_DIR="$work/chromium" \
                timeout 30s python3 -B "$here/ansi2png.py" "$out/$stem.ans" "$out/$stem.png" >/dev/null &&
                [[ -s $out/$stem.png ]]; then
                screen="$stem.png ($stem.ans)"
            else
                screen="$stem.ans (png failed)"
                result=FAIL
            fi
        fi
    else
        screen='capture failed'
        result=FAIL
    fi
    printf '%s\0' "$n" "$step" "$expectation" "$result" "$screen" >> "$rows"
    if [[ $result = FAIL ]]; then failed=1; fi
done
"${helper[@]}" results "$out" "$rows"
exit "$failed"

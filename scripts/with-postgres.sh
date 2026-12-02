#!/usr/bin/env bash
# 测试 PostgreSQL 供给器：ZHIXU_REGISTRY_POSTGRES_TEST_URL 已设时直接透传；
# 未设时拉起一次性 docker postgres:16-alpine（Docker 原子随机端口），就绪后注入
# ZHIXU_REGISTRY_POSTGRES_TEST_URL 并运行命令，退出或收到 INT/TERM 时自动清理子进程与容器。
set -euo pipefail

die() {
  echo "with-postgres: $1" >&2
  exit 1
}

if [[ "${1:-}" == "--" ]]; then
  shift
fi

[[ $# -gt 0 ]] || die "usage: with-postgres.sh [--] COMMAND [ARGS...]"

env_name="ZHIXU_REGISTRY_POSTGRES_TEST_URL"
if [[ -n "${!env_name:-}" ]]; then
  exec "$@"
fi

command -v docker >/dev/null 2>&1 || \
  die "docker is required when ${env_name} is not provided"

image="${ZHIXU_TEST_POSTGRES_IMAGE:-postgres:16-alpine}"
rand_suffix="$(LC_ALL=C od -An -tx1 -N4 /dev/urandom | tr -d ' \n')"
container="zhixu-store-test-pg-$$-${rand_suffix}"
password="test"
child_pid=""
cleaned=0

cleanup() {
  if [[ "${cleaned}" -eq 1 ]]; then
    return
  fi
  cleaned=1
  if [[ -n "${child_pid}" ]] && kill -0 "${child_pid}" 2>/dev/null; then
    kill -TERM "${child_pid}" 2>/dev/null || true
    wait "${child_pid}" 2>/dev/null || true
  fi
  docker rm -f "${container}" >/dev/null 2>&1 || true
}

on_signal() {
  local sig="$1"
  cleanup
  if [[ "${sig}" == "INT" ]]; then
    exit 130
  fi
  exit 143
}

trap cleanup EXIT
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM

docker run --rm -d --name "${container}" \
  -p "127.0.0.1::5432" \
  -e "POSTGRES_PASSWORD=${password}" \
  -e "TZ=UTC" \
  "${image}" >/dev/null

port="$(docker port "${container}" 5432/tcp | head -n1 | awk -F: '{print $NF}')"
[[ -n "${port}" ]] || die "failed to resolve mapped postgres port"

for _ in $(seq 1 120); do
  if docker exec "${container}" pg_isready -h 127.0.0.1 -p 5432 -U postgres -q >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
docker exec "${container}" pg_isready -h 127.0.0.1 -p 5432 -U postgres -q >/dev/null 2>&1 || \
  die "postgres container failed to become ready"

dsn="$(printf 'postgres://postgres:%s@127.0.0.1:%s/postgres?sslmode=disable' "${password}" "${port}")"
export "${env_name}=${dsn}"

"$@" &
child_pid=$!
set +e
wait "${child_pid}"
status=$?
set -e
child_pid=""
exit "${status}"

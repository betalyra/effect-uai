# sandbox-openshell: integration test

End-to-end test for `@effect-uai/openshell` against a running OpenShell
gateway: exec, files, process termination, stdin streaming, network policy,
port exposure, and detached sandboxes.

Excluded from the default `pnpm test` run. This folder is its own pnpm
workspace root and only links packages from the monorepo.

## Prerequisites

- A reachable OpenShell gateway
- The monorepo installed and built once from the repo root:
  `pnpm install && pnpm build`

## Run

From the repo root:

```bash
pnpm -C integration-tests/sandbox-openshell install

mtls=~/.config/openshell/gateways/GATEWAY_NAME/mtls
OPENSHELL_GATEWAY_URL=https://localhost:17670 \
OPENSHELL_CA_CERT=$mtls/ca.crt \
OPENSHELL_CLIENT_CERT=$mtls/tls.crt \
OPENSHELL_CLIENT_KEY=$mtls/tls.key \
  pnpm test:integration:openshell
```

| Variable                | Meaning                                                        |
| ----------------------- | -------------------------------------------------------------- |
| `OPENSHELL_GATEWAY_URL` | Gateway URL. Required.                                         |
| `OPENSHELL_CA_CERT`     | Path to the CA certificate. Omit for the system roots.         |
| `OPENSHELL_CLIENT_CERT` | Path to the mTLS client certificate.                           |
| `OPENSHELL_CLIENT_KEY`  | Path to the mTLS client key.                                   |
| `OPENSHELL_TOKEN`       | OIDC token, instead of a client certificate.                   |
| `OPENSHELL_TEST_IMAGE`  | Image with `sh` and `python3`. Defaults to `python:3.12-slim`. |

The network tests need the gateway's host to reach `example.com`.

Not covered: GPU, credential providers, CIDR rules, and raw `policy`.

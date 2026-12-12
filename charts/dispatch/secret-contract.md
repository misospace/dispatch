# Secret Contract

The dispatch chart **does not create Secrets**. It reads environment variables
from Secrets you already have. Your platform (ExternalSecret, SOPS, Vault, etc.)
must provision them.

There is no `existingSecret` value and no `database:` block. Environment
variables reach the workloads through two explicit value pairs:

| Workload | Values | Default |
|---|---|---|
| Server Deployment | `controllers.main.containers.main.env` / `controllers.main.containers.main.envFrom` | `envFrom: dispatch` |
| Migrations hook Job | `migrations.env` / `migrations.envFrom` | `envFrom: dispatch` |

## Default configuration

Out of the box, both the server pod and the migration Job load every key from
one Secret named `dispatch`:

```yaml
# values.yaml (chart defaults)
controllers:
  main:
    containers:
      main:
        envFrom:
          - secretRef:
              name: dispatch
migrations:
  envFrom:
    - secretRef:
        name: dispatch
```

Create that Secret yourself. The chart never creates or manages it.

### Required keys in `dispatch`

| Key | Description | Example |
|-----|-------------|---------|
| `DISPATCH_AGENT_TOKEN` | Bearer token for the Dispatch agent API (maintainer tier) | Any strong secret |
| `GITHUB_TOKEN` | Personal access token for GitHub API calls | `ghp_xxxxxxxxxxxx` |
| `GITHUB_REPOSITORIES` | One-time seed of tracked repos, comma or newline separated; read only while no repo is tracked, afterwards managed via the `/automation` UI or `POST /api/automation/repos` | `myorg/repo1,myorg/repo2` |
| `DATABASE_URL` | PostgreSQL connection string (omit only if it lives in another Secret — see below) | `postgresql://user:pass@host/db` |
| `NEXTAUTH_SECRET` | NextAuth.js JWT signing secret; required when `DISPATCH_AUTH_MODE: oidc` (the OIDC rows below) | 64-char hex from `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `DISPATCH_AUTH_USERNAME` | Basic-auth operator username; required when `DISPATCH_AUTH_MODE: basic` — without it every basic-auth login is rejected | `operator` |
| `DISPATCH_AUTH_PASSWORD` | Basic-auth operator password; required when `DISPATCH_AUTH_MODE: basic` | Any strong secret |

### Optional keys

| Key | Description |
|-----|-------------|
| `DISPATCH_LLM_BASE_URL` | OpenAI-compatible LLM base URL for the hosted groomer |
| `DISPATCH_LLM_API_KEY` | API key for the LLM provider |
| `DISPATCH_GROOMER_MODEL` | Model the hosted groomer sends to the completions API |
| `DISPATCH_GROOMER_EXPLORE_MODEL` | Optional model for the hosted groomer's repository exploration stage (#1789); unset keeps the single-model default |
| `DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS` | Optional exploration model's real context window (tokens); required when `DISPATCH_GROOMER_EXPLORE_MODEL` binds a different model — config load fails without it |
| `DISPATCH_OIDC_ISSUER` | OIDC issuer URL when `DISPATCH_AUTH_MODE: oidc` |
| `DISPATCH_OIDC_CLIENT_ID` | OIDC client ID |
| `DISPATCH_OIDC_CLIENT_SECRET` | OIDC client secret |

The three LLM keys above are required when hosted grooming is enabled
(`DISPATCH_HOSTED_GROOMER_ENABLED`): config load throws when any one of them
is missing.

`DISPATCH_OIDC_ISSUER`, `DISPATCH_OIDC_CLIENT_ID` and `DISPATCH_OIDC_CLIENT_SECRET`
are optional only outside OIDC mode: when `DISPATCH_AUTH_MODE: oidc` all three
are required, and startup aborts listing any that are missing.

## Database credentials in a separate Secret

To keep `DATABASE_URL` in its own Secret (for example one managed by your
database operator), set it as a `secretKeyRef` in **both** places. Migrations
run only in the pre-install/pre-upgrade hook Job — the server pod always starts
with `SKIP_DB_MIGRATIONS=true` — so each workload needs its own reference:

```yaml
# values.yaml
controllers:
  main:
    containers:
      main:
        env:
          DATABASE_URL:
            valueFrom:
              secretKeyRef:
                name: dispatch-db
                key: uri
migrations:
  env:
    DATABASE_URL:
      valueFrom:
        secretKeyRef:
          name: dispatch-db
          key: uri
```

The referenced Secret must contain:

| Key | Description |
|-----|-------------|
| `uri` (or whichever `key` you pick) | PostgreSQL connection string |

An `env` entry accepts a plain string or a `valueFrom` map, and both render
through for the Deployment and the Job. If you keep the default
`envFrom: dispatch` too, Kubernetes gives the plain `env` entry precedence over
`envFrom`, so a stale `DATABASE_URL` key in `dispatch` is simply overridden.

## Secret rotation

Kubernetes reads `env` and `envFrom` values when the container starts. A new
value in a Secret takes effect only after the pod restarts. Restart the server
pod to load the rotated values. The migration Job reads the Secret again on its
next run.

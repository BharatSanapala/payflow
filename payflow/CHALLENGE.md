# PayFlow DevOps Challenge

You get a working application. Your job is to take it from "runs on my laptop" to "runs on EKS, deploys itself from Git, and tells me when it is broken" – the same work a DevOps engineer does at a real company.

**How to use this file**

- Do **one phase at a time**, in order. Each phase builds on the one before.
- Each phase lists **tasks**, a **done when** checklist, and the **interview questions** it prepares you for. Answer those questions out loud when you finish a phase.
- Hints tell you *what* to look for, not the full answer. Stuck for more than 30 minutes? Ask for help – that's normal.
- Commit after every task with a clear message. Your Git history is part of what recruiters see.

**Cost warning for Phases 3–7:** EKS, NAT gateways and RDS bill by the hour. Set an AWS budget alert before Phase 3, and run `terraform destroy` at the end of every session. Phases 0–2 cost nothing.

| Phase | What you build | Main skills | Cost |
|---|---|---|---|
| 0 | Run it, understand it, put it on GitHub | Git, Linux | free |
| 1 | Containers and docker compose | Docker, nginx | free |
| 2 | CI pipeline | GitHub Actions or Jenkins, SonarQube, Trivy | free |
| 3 | AWS infrastructure | Terraform, VPC, EKS, ECR, RDS, IAM | paid |
| 4 | Deploy to Kubernetes | Kubernetes, Helm, Ingress, HPA | paid |
| 5 | Monitoring and logging | Prometheus, Grafana, alerting, logs | paid |
| 6 | GitOps | ArgoCD | paid |
| 7 | Break-and-fix drills | Troubleshooting | paid |
| 8 | Show it off | README, LinkedIn, interview story | free |

Phases 0–2 alone already make a solid GitHub project. Everything after that makes it outstanding.

---

## Phase 0 – Run it, understand it, own it

**Tasks**

1. Create a **new public GitHub repository** called `payflow` and push this code to `main`. Protect `main` (require pull requests).
2. Run the app locally (see README). Register two users and send money.
3. Read each service's code just enough to answer: which service talks to which, which database each owns, and what happens if Redis is down during a payment.
4. Follow one request through the logs using its `request_id`.
5. From now on, work on feature branches (`feature/docker`, `feature/ci`, …) and merge with pull requests.

**Done when**

- [ ] Repo is on GitHub, `main` is protected
- [ ] You can draw the architecture from memory
- [ ] You found one payment's `request_id` in the gateway, payment-service and account-service logs

**Interview questions**

- What's the difference between `git merge` and `git rebase`? When would you use each?
- How do you undo a commit that's already pushed to a shared branch?
- What is a microservice? What problems does it create compared to a monolith?

---

## Phase 1 – Containers

**Tasks**

1. Write a `Dockerfile` for each of the five backend services. Requirements:
   - **Multi-stage** builds where it helps (definitely for Go).
   - Run as a **non-root** user.
   - Small images: Go → `scratch` or `gcr.io/distroless/static`; Node → `node:20-alpine` (or slim) with `npm ci --omit=dev`; Python → `python:3.12-slim`.
   - Copy dependency files first and install, *then* copy source – so code changes don't reinstall dependencies.
   - A `HEALTHCHECK` (or rely on compose healthchecks).
2. Add a `.dockerignore` to each service (`node_modules`, `.venv`, tests, `.git`).
3. Containerise the **frontend** with `nginx:alpine`. Write an `nginx.conf` that serves the static files and **proxies `/api/` to the gateway**. (In compose the gateway no longer serves the frontend – don't set `FRONTEND_DIR`.)
4. Write `docker-compose.yml` with all 7 containers: frontend, 5 services, Postgres, Redis.
   - Mount `scripts/init-db.sql` into Postgres' `/docker-entrypoint-initdb.d/`.
   - Named volume for Postgres data.
   - `healthcheck` on Postgres and Redis, and `depends_on: condition: service_healthy`.
   - Put secrets (`JWT_SECRET`, DB passwords) in a `.env` file that is **git-ignored**; commit a `.env.example`.
   - Only the frontend is published to the host (e.g. `3000:80`). Everything else stays on the internal network.
5. Scan every image: `trivy image <image>`. Fix anything CRITICAL (usually by changing the base image).

**Done when**

- [ ] `docker compose up -d` starts everything and the app works at http://localhost:3000
- [ ] `docker compose ps` shows all containers healthy
- [ ] notification-service image is under 25 MB, Node images under 200 MB (`docker images`)
- [ ] `docker exec <container> id` shows a non-root user
- [ ] No CRITICAL vulnerabilities in Trivy
- [ ] `docker compose down` then `up` again – your users and balances are still there (volume works)

**Hints**

- Go static binary: `CGO_ENABLED=0 go build -o app .`
- nginx: `location /api/ { proxy_pass http://api-gateway:8080; }` – think about whether you want a trailing slash on `proxy_pass` (it changes the path!).
- uvicorn in a container must listen on `0.0.0.0`, not `127.0.0.1`. The account-service command is `uvicorn main:app --host 0.0.0.0 --port 4002` from the `src/` folder.

**Interview questions**

- What's the difference between `CMD` and `ENTRYPOINT`? `COPY` and `ADD`?
- How do multi-stage builds reduce image size? What's distroless?
- Why run containers as non-root?
- Your container exits immediately after starting. How do you debug it?
- What's the difference between a bind mount and a named volume?
- How does Docker layer caching work, and how did you order your Dockerfile to use it?

---

## Phase 2 – CI pipeline

Pick **GitHub Actions** (easiest to show on GitHub) or **Jenkins** (what you use at work). Doing both is a great stretch goal.

**Tasks**

1. One pipeline per service, triggered only when **that service's folder changes** (path filters).
2. Stages, in order:
   1. Install dependencies and **run tests** (`npm test`, `pytest`, `go test ./...`)
   2. **SonarQube / SonarCloud** scan with a quality gate (SonarCloud is free for public repos)
   3. **Build** the Docker image, tagged with the **Git commit SHA** (never only `latest`)
   4. **Trivy** scan – **fail the pipeline** on CRITICAL vulnerabilities
   5. **Push** to a registry – GitHub Container Registry now (free); Amazon ECR after Phase 3
3. Pull requests run stages 1–4 only. Merges to `main` also push.
4. Cache dependencies between runs (npm cache, pip cache, Go module cache, Docker layer cache).
5. After Phase 3: authenticate to AWS with **OIDC** (GitHub → IAM role), not stored access keys.

**Done when**

- [ ] Changing only `services/payment-service/` runs only the payment-service pipeline
- [ ] A failing test blocks the merge
- [ ] Introducing a vulnerable base image (e.g. an old `node:14`) fails the Trivy stage
- [ ] Images in the registry are tagged with commit SHAs
- [ ] A status badge in the README

**Stretch**

- Write real unit tests for auth-service or payment-service (they only have a syntax check now).
- A Jenkinsfile version of the same pipeline, running Jenkins in Docker with a Docker-in-Docker or Kaniko agent.

**Interview questions**

- Walk me through your CI/CD pipeline from commit to production.
- How do you handle secrets in pipelines?
- Why tag images with the commit SHA instead of `latest`?
- Your pipeline takes 25 minutes. How do you speed it up?
- What's a SonarQube quality gate? What happens when it fails?
- What is OIDC federation and why is it better than access keys in CI?

---

## Phase 3 – AWS infrastructure with Terraform

Region suggestion: `ap-south-1` (Mumbai).

**Tasks**

1. **Remote state**: an S3 bucket (versioning + encryption on) for state, with locking (a DynamoDB table, or S3 native locking with `use_lockfile = true` on recent Terraform versions). Create these once, by hand or with a tiny separate Terraform config.
2. Structure the code as **modules** with an environment folder:
   ```
   terraform/
   ├── modules/{vpc,eks,ecr,rds}/
   └── envs/dev/{main.tf,variables.tf,outputs.tf,backend.tf,terraform.tfvars}
   ```
   Using the official `terraform-aws-modules` for VPC and EKS is fine and realistic – but be able to explain every input you set.
3. **VPC**: 2 Availability Zones, public and private subnets, **one** NAT gateway (to save money), subnet tags that the AWS Load Balancer Controller needs.
4. **EKS**: managed node group in the **private** subnets, 2 × `t3.medium` (or spot instances), cluster add-ons for VPC CNI, CoreDNS, kube-proxy and the EBS CSI driver.
5. **ECR**: one repository per service, with image scanning on push and a lifecycle policy (keep the last 10 images).
6. **RDS PostgreSQL**: `db.t4g.micro`, private subnets only, a security group that allows port 5432 **only from the EKS nodes**. Store the master password in **AWS Secrets Manager** (`manage_master_user_password = true`).
7. **Redis**: run it in the cluster for now (cheaper). Stretch: ElastiCache.
8. **IAM for pods**: IRSA or EKS Pod Identity – at least for the AWS Load Balancer Controller.
9. Tag everything (`project = payflow`, `env = dev`, `owner = <you>`).

**Done when**

- [ ] `terraform plan` on a clean checkout shows no changes after `apply`
- [ ] `aws eks update-kubeconfig ...` then `kubectl get nodes` shows Ready nodes
- [ ] RDS has **no** public access
- [ ] `terraform destroy` removes everything cleanly (check the bill the next day)

**Hints**

- Run `terraform fmt -recursive` and `terraform validate` before every commit. Add `tflint` and `checkov` to CI later.
- The RDS init (creating the three databases and users) is a one-time job: a Kubernetes `Job` running `psql -f init-db.sql` in Phase 4 works well.

**Interview questions**

- What is Terraform state? Why remote, why locking? What happens if two people apply at once?
- Someone changed a security group in the console. How does Terraform find out and what do you do?
- `terraform import` – when have you needed it?
- Explain public vs private subnets, NAT gateway vs internet gateway.
- How do pods get AWS permissions without access keys? (IRSA / Pod Identity)
- How do you manage dev, staging and prod with the same code?

---

## Phase 4 – Deploy to Kubernetes with Helm

**Tasks**

1. Write **one reusable Helm chart** (`helm/payflow-service`) used by all five services with a different values file each – that's how real teams avoid copy-paste. The frontend can use the same chart or its own.
2. For every service:
   - `Deployment` with **2 replicas**, `resources.requests` and `limits`
   - **Probes**: liveness → `/health`, readiness → `/ready`, with sensible `initialDelaySeconds`
   - `Service` (ClusterIP)
   - `ConfigMap` for normal settings, `Secret` for `DATABASE_URL` and `JWT_SECRET`
   - `securityContext`: non-root, read-only root filesystem where possible
   - `PodDisruptionBudget` (`minAvailable: 1`)
3. Install the **AWS Load Balancer Controller** (Helm) and create one **Ingress** (ALB): `/` → frontend, `/api` → api-gateway.
4. **HPA** on api-gateway and payment-service (CPU 70%). Requires metrics-server.
5. Redis as a `StatefulSet` (or the Bitnami Helm chart) with a persistent volume.
6. A `Job` that creates the three databases on RDS (from `scripts/init-db.sql`).
7. Separate **namespaces**: `payflow-dev` (and later `payflow-prod`).
8. **Stretch:** `NetworkPolicy` so only the gateway can call the services, and only payment-service can call `/internal` endpoints of auth and account. Pull secrets from AWS Secrets Manager with **External Secrets Operator** instead of plain Kubernetes Secrets.

**Done when**

- [ ] The app works through the ALB URL
- [ ] `kubectl rollout restart deploy/payment-service` causes **zero failed requests** (test with a loop of curl calls)
- [ ] Load test the gateway (`hey` or `k6`) and watch the HPA add pods
- [ ] Scale notification-service to 3 replicas – each payment still produces exactly one notification per user (consumer groups at work)
- [ ] `helm upgrade` and `helm rollback` both work

**Interview questions**

- Liveness vs readiness vs startup probes – what happens when each fails?
- Requests vs limits. What's OOMKilled? What's CPU throttling?
- Deployment vs StatefulSet vs DaemonSet.
- How does a request get from the internet to your pod? (DNS → ALB → target group → pod IP)
- How does a rolling update avoid downtime? What role do readiness probes play?
- ConfigMap vs Secret. Are Kubernetes Secrets actually secure?
- Why did you make one Helm chart for five services?

---

## Phase 5 – Monitoring, alerting and logs

**Tasks**

1. Install **kube-prometheus-stack** with Helm (Prometheus, Alertmanager, Grafana, node-exporter, kube-state-metrics).
2. Make Prometheus scrape all five services' `/metrics` with `ServiceMonitor` resources (add them to your Helm chart).
3. Build **your own Grafana dashboard** (not just an imported one) with the **RED** method for each service:
   - Rate: `sum by (service) (rate(http_requests_total[5m]))`
   - Errors: share of `status=~"5.."`
   - Duration: p95 from `http_request_duration_seconds_bucket` with `histogram_quantile`
   - Business panels: `payments_total` by status, `notification_events_processed_total`
4. Write **alert rules** (`PrometheusRule`):
   - Payment-service 5xx rate above 5% for 5 minutes
   - Any pod restarting more than 3 times in 15 minutes
   - Failed payments spiking
   Route alerts to email or a Slack/Discord webhook.
5. **Prove the alerts work**: set `FAULT_ERROR_RATE=0.3` on payment-service and watch the alert fire. Set `FAULT_LATENCY_MS=6000` and see the gateway return 504s.
6. **Logs**: ship container logs to **Loki** (with Grafana) or **EFK/ELK** (you know ELK – either is fine). Search all logs for one `request_id`.

**Done when**

- [ ] Dashboard shows live traffic for all services
- [ ] You triggered at least two alerts on purpose and received them
- [ ] You can find every log line for one payment across four services in one search

**Interview questions**

- How does Prometheus collect metrics? Pull vs push. What is an exporter?
- Write a PromQL query for error rate. Why `rate()` and not the raw counter?
- What are the four golden signals / the RED method?
- How do you avoid alert fatigue?
- Your dashboard says p95 latency doubled. How do you find the cause?
- Logs vs metrics vs traces – when do you use each?

---

## Phase 6 – GitOps with ArgoCD

**Tasks**

1. Install **ArgoCD** in the cluster (Helm).
2. Keep the desired state in Git: either a separate `payflow-config` repo or a `deploy/` folder with the Helm values per environment.
3. Create ArgoCD `Application`s (stretch: the **app-of-apps** pattern) with **auto-sync** and **self-heal** for dev.
4. Change your CI: instead of deploying, it **updates the image tag** in the config repo (a commit). ArgoCD rolls it out.
5. Prod uses **manual sync**.

**Done when**

- [ ] A merged code change reaches the dev cluster without anyone running `kubectl` or `helm`
- [ ] `kubectl scale deploy/api-gateway --replicas=0` gets reverted automatically (self-heal)
- [ ] A bad release is rolled back with `git revert`

**Stretch:** Argo Rollouts canary for payment-service (10% → 50% → 100%) with an automatic Prometheus analysis that aborts on errors.

**Interview questions**

- What is GitOps? Push-based CD vs pull-based CD.
- How do you roll back with ArgoCD?
- How do you manage secrets in a GitOps repo? (Sealed Secrets, External Secrets, SOPS)
- How do you promote a release from dev to prod?

---

## Phase 7 – Break-and-fix drills

Real interviews are full of "production is down, what do you do?" questions. Break the system on purpose, then fix it **using only kubectl, logs and dashboards** – no peeking at what you changed. Better: ask a friend (or Claude) to break it for you.

For each drill, write down: symptom → what you checked → root cause → fix → how to prevent it.

| # | Break it like this | What you should see |
|---|---|---|
| 1 | Wrong DB password in payment-service's Secret | Pod keeps restarting after ~1 min of retries → `CrashLoopBackOff` |
| 2 | Image tag that doesn't exist | `ImagePullBackOff` |
| 3 | Memory limit of `20Mi` on account-service | `OOMKilled` |
| 4 | Scale Redis to 0 | payment-service and notification-service go **NotReady** (their readiness checks Redis), so the gateway returns 502 for payments. Discuss: should a payment service stop taking payments because its event bus is down? |
| 5 | `FAULT_LATENCY_MS=6000` on payment-service | gateway returns **504**, latency panel spikes |
| 6 | Readiness probe path set to `/readyz` | pods Running but `0/1` ready, Service has no endpoints |
| 7 | Wrong Ingress path or service port | ALB returns 404 / 502 |
| 8 | Run 2 notification-service replicas, `kubectl delete pod` one while payments are flowing | events the deleted pod hadn't acknowledged are reclaimed by the other pod after ~30s (`XAUTOCLAIM`) – no notification lost |
| 9 | Request 4 CPUs for every pod | pods stuck `Pending` – `Insufficient cpu` |
| 10 | Remove the NAT gateway route from a private subnet | new pods on those nodes can't pull images (even from ECR, unless you added VPC endpoints) → `ImagePullBackOff`; nodes may fail to join |

**Interview questions this answers:** "A pod is in CrashLoopBackOff, walk me through it." "Users report the site is slow." "A deployment succeeded but users see errors."

---

## Phase 8 – Show it off

1. **README**: an architecture diagram of *your* setup (AWS + EKS + CI/CD + monitoring), the tech stack, screenshots of the Grafana dashboard and ArgoCD, and "what I'd do next".
2. **LinkedIn**: one post per phase, short – what you built, one thing that broke and how you fixed it, link to the repo. Add the repo to your profile's Projects section.
3. **Resume**: one project entry with 3 bullets (architecture, CI/CD + GitOps, monitoring + drills).
4. **Your 5-minute interview story**, practised out loud:
   1. What the app is (one sentence)
   2. The architecture
   3. How code gets to production (CI → registry → ArgoCD → EKS)
   4. How you know it's healthy (metrics, alerts, logs)
   5. One real problem you hit and fixed
   6. What you'd improve (outbox pattern for events, multi-region, canary releases…)

---

### Design questions this app is built to raise

You'll get asked about these. Think them through as you go:

- payment-service publishes the event *after* the database commit. If Redis is down at that moment, the event is lost. How would the **transactional outbox** pattern fix that?
- The gateway has a 5-second timeout but no retries. When are retries dangerous for payments? How does the `idempotency-key` help?
- All services share one RDS instance (separate databases). What are the trade-offs versus one instance per service?
- notification-service keeps only the last 50 notifications in Redis. What happens if Redis loses its data? Should it?

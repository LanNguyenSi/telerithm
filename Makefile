COMPOSE=docker compose

.PHONY: setup backend frontend build up down logs init dev deploy deploy-backend deploy-frontend deploy-preflight prod-logs require-clean-tree

# One-time setup for running backend and frontend outside Docker: starts the
# datastores (this also creates the ClickHouse tables from
# backend/clickhouse/init.sql), copies the example env files when missing,
# installs dependencies and applies the committed Postgres migrations
# (backend/scripts/migrate.sh, the same step the backend container runs at
# start). See CONTRIBUTING.md.
setup:
	$(COMPOSE) up -d --wait postgres clickhouse redis
	test -f backend/.env || cp backend/.env.example backend/.env
	test -f frontend/.env.local || cp frontend/.env.local.example frontend/.env.local
	cd backend && npm install && npm run db:migrate
	cd frontend && npm install
	@echo "Set REGISTRATION_MODE=open (or ADMIN_EMAIL to your address) in backend/.env before you sign up."
	@echo "Then run make backend and make frontend in two shells."

backend:
	@test -f backend/.env || echo "backend/.env is missing: run 'make setup' once first (datastores, .env files, schema)."
	cd backend && npm run dev

frontend:
	@test -f frontend/.env.local || echo "frontend/.env.local is missing: run 'make setup' once first (datastores, .env files, schema)."
	cd frontend && npm run dev

build:
	$(COMPOSE) build

up:
	$(COMPOSE) up -d

down:
	$(COMPOSE) down

logs:
	$(COMPOSE) logs --tail=200 -f

init:
	$(COMPOSE) build
	$(COMPOSE) up -d
	@echo "Telerithm is starting at http://localhost:3000"
	@echo "API docs at http://localhost:4000/docs"

dev:
	@echo "Local npm dev servers: make setup once, then make backend / make frontend"
	@echo "Docker stack: make init"

# ── Production Deploy (Stone's VPS) ──────────────────────────────────────────
PROD_COMPOSE=docker-compose.traefik.yml
PROD_ENV=.env.production

# The deploy targets refuse to run when a tracked file has local changes
# (staged or not), instead of stashing them: a stash that is never popped
# silently drops the change. Commit the change on this checkout (git pull
# --rebase below replays it on top of master) or revert it, then deploy again.
# Untracked files such as .env.production do not count. They also refuse to
# run in the middle of a rebase or merge, or on a detached HEAD (a rebase that
# stopped on a conflict leaves both), where pulling again would pile up state.
# They refuse on any branch other than master: each target runs git pull
# --rebase origin master and builds that working tree, so a run from a feature
# branch would rebase that branch onto master and ship it (migrations included).
# The name is matched exactly against refs/heads/master, so feature/master or
# master-fix are refused and a tag named master next to the branch is not. The
# expected branch is written into this Makefile; no environment variable and
# no make command-line variable sets it.
require-clean-tree:
	@for state in rebase-merge rebase-apply MERGE_HEAD; do \
		path=$$(git rev-parse --git-path $$state) || { echo "make: cannot read the git status; refusing to deploy." >&2; exit 1; }; \
		if [ -e "$$path" ]; then \
			echo "make: refusing to deploy, a rebase or merge is in progress ($$state). Finish or abort it (git rebase --continue or --abort, git merge --abort), then run make again." >&2; \
			exit 1; \
		fi; \
	done; \
	git symbolic-ref -q HEAD >/dev/null || { echo "make: refusing to deploy, HEAD is detached. Check out a branch (git switch master), then run make again." >&2; exit 1; }; \
	fullref=$$(git symbolic-ref HEAD) || { echo "make: cannot read the current branch; refusing to deploy." >&2; exit 1; }; \
	if [ "$$fullref" != "refs/heads/master" ]; then \
		echo "make: refusing to deploy, branch '$${fullref#refs/heads/}' is checked out but these deploy targets run on 'master' only (they run git pull --rebase origin master and build that tree). Switch to it (git switch master), then run make again." >&2; \
		exit 1; \
	fi; \
	status=$$(git status --porcelain --untracked-files=no) || { echo "make: cannot read the git status; refusing to deploy." >&2; exit 1; }; \
	if [ -n "$$status" ]; then \
		echo "make: refusing to deploy, tracked files have local changes:" >&2; \
		echo "$$status" >&2; \
		echo "Commit them on this checkout or revert them (see DEPLOYMENT.md, Updating), then run make again. Nothing was stashed or discarded." >&2; \
		exit 1; \
	fi

# Render the production compose file exactly as the deploy targets use it and
# refuse when a variable it references is not set. Compose only warns for such
# a variable ("The ... variable is not set. Defaulting to a blank string.") and
# would go on to recreate Postgres and the backend on a blank password.
# `config --quiet` validates and interpolates without printing the rendered
# config, so resolved values stay out of the terminal: on success it prints
# nothing or only the warning; on failure it prints its own error, which can
# quote a malformed line of the env file. The deploy targets run this twice:
# once before `git pull --rebase`, so a bad env file stops the deploy before
# anything changes, and once right after it, because the pull can bring in a
# compose file that references a new variable and only the pulled file is the
# one that gets built. The check is one variable that the deploy-preflight
# target and the three deploy recipes expand inline: the copy that runs after
# the pull is the text this make parsed before it, so a pulled Makefile cannot
# rename, empty or weaken it (a recursive $(MAKE) deploy-preflight after the
# pull would run the pulled recipe instead of this one). POSTGRES_PASSWORD is
# required inside $(PROD_COMPOSE) (the `:?` form, so compose exits non-zero
# here), but every other referenced variable would only warn, and some compose
# versions warn and still exit 0, so the captured output (stdout and stderr)
# is checked for the warning text too.
# Before docker is called, it also refuses the placeholder password `change-me`
# (also quoted) that earlier versions of .env.production.example shipped. Only
# $(PROD_ENV) is read, and of several assignments the last one counts, as in
# compose. A POSTGRES_PASSWORD in the shell wins over the file in compose and is
# not checked here.
define DEPLOY_PREFLIGHT
test -f $(PROD_ENV) || { echo "make: refusing to deploy, $(PROD_ENV) does not exist. Create it (cp .env.production.example $(PROD_ENV), then fill it in), then run make again." >&2; exit 1; }; \
	if grep -E '^[^#[:alnum:]_]*(export[[:space:]]+)?POSTGRES_PASSWORD[[:space:]]*[=:]' $(PROD_ENV) | tail -n 1 \
		| grep -Eq '^[^=:]*[=:][[:space:]]*("change-me"|'\''change-me'\''|change-me([[:space:]]+#.*)?[[:space:]]*$$)'; then \
		echo 'make: refusing to deploy: POSTGRES_PASSWORD in $(PROD_ENV) is the placeholder change-me. Nothing was built or recreated. If the database already exists, editing the file alone breaks the login: rotate the password first (DEPLOYMENT.md, "Rotating the PostgreSQL password").' >&2; \
		exit 1; \
	fi; \
	out=$$(docker compose -f $(PROD_COMPOSE) --env-file $(PROD_ENV) config --quiet 2>&1) || { \
		echo "make: refusing to deploy: docker compose -f $(PROD_COMPOSE) --env-file $(PROD_ENV) config --quiet failed, so $(PROD_COMPOSE) does not render with the variables in $(PROD_ENV). Nothing was built or recreated. Its message:" >&2; \
		printf '%s\n' "$$out" >&2; \
		exit 1; \
	}; \
	if printf '%s\n' "$$out" | grep "variable is not set" >&2; then \
		echo "make: refusing to deploy: a variable referenced by $(PROD_COMPOSE) is not set in $(PROD_ENV) (the lines above). Nothing was built or recreated." >&2; \
		exit 1; \
	fi
endef

# The target depends on require-clean-tree: under `make -j` prerequisites run
# in parallel, and without this dependency the preflight could call docker
# while the tree check is still on its way to refusing.
deploy-preflight: require-clean-tree
	@$(DEPLOY_PREFLIGHT)

deploy: require-clean-tree deploy-preflight
	git pull --rebase origin master
	@$(DEPLOY_PREFLIGHT)
	docker compose -f $(PROD_COMPOSE) --env-file $(PROD_ENV) build --pull --no-cache
	docker compose -f $(PROD_COMPOSE) --env-file $(PROD_ENV) up -d
	@echo "✅ Deployed. Check https://demo.telerithm.cloud"

deploy-backend: require-clean-tree deploy-preflight
	git pull --rebase origin master
	@$(DEPLOY_PREFLIGHT)
	docker compose -f $(PROD_COMPOSE) --env-file $(PROD_ENV) build --pull --no-cache backend
	docker compose -f $(PROD_COMPOSE) --env-file $(PROD_ENV) up -d --no-deps --force-recreate backend
	@echo "✅ Backend deployed"

deploy-frontend: require-clean-tree deploy-preflight
	git pull --rebase origin master
	@$(DEPLOY_PREFLIGHT)
	docker compose -f $(PROD_COMPOSE) --env-file $(PROD_ENV) build --pull --no-cache frontend
	docker compose -f $(PROD_COMPOSE) --env-file $(PROD_ENV) up -d --no-deps --force-recreate frontend
	@echo "✅ Frontend deployed"

prod-logs:
	docker compose -f $(PROD_COMPOSE) --env-file $(PROD_ENV) logs --tail=200 -f

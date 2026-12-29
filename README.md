# Roadmapper

A multi-project Gantt/roadmap planning board. Projects contain a hierarchy of
tasks (phases → sub-phases → leaf tasks) with budgets and status
that roll up automatically to their parents. Tasks can depend on one another,
transition into tasks in *other* projects, and carry milestone / key-event /
decision-point / demonstration markers. The board renders a portfolio view across all
projects and a drill-in view per project, with fiscal-year/quarter timeline
bands, a critical-path highlighter, filtering, CSV/JSON export, and
a view-only HTML export: one file anyone can open in a browser, with no server
or login.

The frontend is a single dependency-free JavaScript file
(`static/board/board.js`) talking to a Django REST Framework API — no
frontend build step required.

## Stack

- Django 5.2, Django REST Framework
- PostgreSQL (via `psycopg`)
- `django-environ` for `.env`-based settings
- `django-htmx`, `django-widget-tweaks` for the server-rendered pages
- Vanilla JS/CSS for the Gantt board (`static/board/`)

## Setup

### 1. Conda environment

Requires [Anaconda](https://www.anaconda.com/download) or
[Miniconda](https://docs.conda.io/en/latest/miniconda.html). From the
repository folder:

```bash
conda create -n roadmapper --override-channels -c conda-forge python=3.12 postgresql=16 pip
conda activate roadmapper
pip install -r requirements.txt
```

This creates a `roadmapper` environment with Python 3.12, PostgreSQL 16 and the
project's Python packages. Run all the commands below with it active, and rerun
the `pip install` line whenever `requirements.txt` changes.

`--override-channels -c conda-forge` gets everything from the community
conda-forge channel, so conda doesn't ask you to accept the terms for
Anaconda's own channels.

### 2. Database

Create the database once. Its files go in `pgdata/`, which git ignores:

```bash
initdb -D pgdata -U roadmapper -A trust -E UTF8
pg_ctl -D pgdata -l postgres.log -w start
createdb -h localhost -U roadmapper roadmapper
```

`-A trust` lets anyone on this computer connect without a password, so use it
for local development only.

Postgres doesn't start by itself after a reboot. To start and stop it later:

```bash
pg_ctl -D pgdata -l postgres.log -w start
pg_ctl -D pgdata stop
```

**Docker instead:** if you'd rather run Postgres in Docker, skip the commands
above and use `docker compose up -d`. Don't run both, since they share port
`5432`.

### 3. Environment variables

```bash
# Windows (Command Prompt)
copy .env.example .env
# macOS/Linux
cp .env.example .env
```

Edit `.env` and set at least `SECRET_KEY` to a unique value. `DATABASE_URL`
already matches the database from step 2, with either conda or Docker.

| Variable | Purpose |
|---|---|
| `SECRET_KEY` | Django's cryptographic signing key. Generate a fresh one per environment — never reuse the example value. |
| `DEBUG` | `True` for local development only. Must be `False` in any deployed environment. |
| `ALLOWED_HOSTS` | Comma-separated hostnames Django will serve. |
| `DATABASE_URL` | Postgres connection string, parsed by `django-environ`. |

### 4. Migrate and create the test user

```bash
python manage.py migrate
python manage.py create_test_user
```

This creates a default admin login for local development: username `test`,
password `test`. It also loads a few richly-detailed example projects
(multi-level task hierarchies, budgets, dependencies, transitions, and all
three marker types) so there's something to look at immediately. It is safe to
re-run: projects that already have tasks are left alone, but an example project
you deleted comes back. The command refuses to run when `DEBUG` is off. Never use this
login on a deployed instance; create a real admin there with
`python manage.py createsuperuser`.

### 5. (Optional) Reseed the demo data

Step 4 already loads the example projects. To load them for a different user,
or to reset them, run the seed command directly:

```bash
python manage.py seed_demo_data --owner test
```

It only touches projects that don't already have tasks; pass `--force` to
wipe and reseed a project that does.

### 6. Run the dev server

```bash
python manage.py runserver
```

Visit `http://127.0.0.1:8000/` and log in with `test` / `test`. Press Ctrl+C to
stop the server.

### Starting it again later

```bash
conda activate roadmapper
pg_ctl -D pgdata -l postgres.log -w start
python manage.py migrate
python manage.py runserver
```

`migrate` only does something when an update has changed the database.

## Project layout

| App | Responsibility |
|---|---|
| `accounts` | Reserved for user-related models/views beyond Django's built-in auth (currently scaffolding only — login/logout are handled by `django.contrib.auth.urls`). |
| `core` | Shared base template (`core/templates/core/base.html`) and the login page template. |
| `projects` | The `Project` model, membership/permissions, the board page, and portfolio-level import/export. |
| `gantt` | The `Task` hierarchy, `TaskDependency`, `TaskTransition`, `TaskMarker` models, the REST API, and per-project export. |
| `config` | Django settings (`config/settings/{base,dev,prod}.py`), URL root, WSGI/ASGI entrypoints. |

## Running tests

With the conda environment active and Postgres running:

```bash
python manage.py test
```

## Settings

`config/settings/base.py` holds settings shared by every environment;
`dev.py` and `prod.py` layer environment-specific overrides on top. Point
`DJANGO_SETTINGS_MODULE` at whichever you need (`manage.py` defaults to
`config.settings.dev`).

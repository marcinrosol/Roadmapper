"""Tests for project visibility rules and the board/portfolio views."""

import datetime
import json
import re

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from gantt.models import Task, TaskTransition

from .models import Project, ProjectMembership

User = get_user_model()


class ProjectAccessTests(TestCase):
    """Verifies board_data only returns projects the requesting user owns
    or is a member of, and that anonymous access is redirected to login."""

    def setUp(self):
        self.owner = User.objects.create_user("owner", password="pass12345")
        self.member = User.objects.create_user("member", password="pass12345")
        self.outsider = User.objects.create_user("outsider", password="pass12345")
        self.project = Project.objects.create(name="Test project", owner=self.owner)
        ProjectMembership.objects.create(project=self.project, user=self.member)

    def test_owner_sees_project_in_board_data(self):
        self.client.login(username="owner", password="pass12345")
        response = self.client.get(reverse("projects:board_data"))
        self.assertEqual(response.status_code, 200)
        ids = [p["id"] for p in response.json()["projects"]]
        self.assertIn(self.project.pk, ids)

    def test_member_sees_project_in_board_data(self):
        self.client.login(username="member", password="pass12345")
        response = self.client.get(reverse("projects:board_data"))
        self.assertEqual(response.status_code, 200)
        ids = [p["id"] for p in response.json()["projects"]]
        self.assertIn(self.project.pk, ids)

    def test_outsider_does_not_see_project_in_board_data(self):
        self.client.login(username="outsider", password="pass12345")
        response = self.client.get(reverse("projects:board_data"))
        self.assertEqual(response.status_code, 200)
        ids = [p["id"] for p in response.json()["projects"]]
        self.assertNotIn(self.project.pk, ids)

    def test_anonymous_redirected_to_login(self):
        response = self.client.get(reverse("projects:board_data"))
        self.assertEqual(response.status_code, 302)


class BoardTests(TestCase):
    """Smoke tests for the board page/data endpoints and the CSV export."""

    def setUp(self):
        self.owner = User.objects.create_user("owner", password="pass12345")
        self.project = Project.objects.create(name="Test project", owner=self.owner)
        self.client.login(username="owner", password="pass12345")

    def test_board_page_loads(self):
        response = self.client.get(reverse("projects:board"))
        self.assertEqual(response.status_code, 200)

    def test_board_data_handles_project_with_no_tasks(self):
        response = self.client.get(reverse("projects:board_data"))
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(len(data["tasks"]), 0)
        self.assertEqual(data["projects"][0]["name"], "Test project")

    def test_project_dates_via_api(self):
        url = f"/api/projects/{self.project.pk}/"

        def patch(**data):
            return self.client.patch(
                url, data=data, content_type="application/json"
            ).status_code

        self.assertEqual(patch(start_date="2026-07-01"), 400)  # needs both
        self.assertEqual(patch(start_date="2026-07-01", end_date="2026-06-01"), 400)
        self.assertEqual(patch(start_date="2026-07-01", end_date="2026-08-01"), 200)
        self.assertEqual(patch(end_date="2026-06-01"), 400)  # before the saved start
        self.assertEqual(patch(name="Renamed"), 200)
        self.assertEqual(patch(start_date=None, end_date=None), 200)

    def test_portfolio_export_csv(self):
        Task.objects.create(
            project=self.project,
            name="Kickoff",
            start_date=datetime.date(2026, 7, 1),
            duration=3,
        )
        response = self.client.get(reverse("projects:portfolio_export_csv"))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Content-Type"], "text/csv")
        body = response.content.decode()
        self.assertIn("Project", body.splitlines()[0])
        self.assertIn("Kickoff", body)


class ProjectOrderTests(TestCase):
    """The order of the projects on the board, set by dragging them."""

    def setUp(self):
        self.owner = User.objects.create_user("owner", password="pass12345")
        self.a, self.b, self.c = (
            Project.objects.create(name=name, owner=self.owner) for name in "ABC"
        )
        self.client.login(username="owner", password="pass12345")

    def reorder(self, ids, **more):
        return self.client.post(
            reverse("projects:board_reorder"),
            data={"projects": ids, **more},
            content_type="application/json",
        ).status_code

    def names(self):
        data = self.client.get(reverse("projects:board_data")).json()
        return "".join(p["name"] for p in data["projects"])

    def test_order_is_kept_and_new_projects_go_on_top(self):
        self.assertEqual(self.names(), "CBA")
        self.assertEqual(self.reorder([self.b.pk, self.a.pk, self.c.pk]), 200)
        self.assertEqual(self.names(), "BAC")
        Project.objects.create(name="D", owner=self.owner)
        self.assertEqual(self.names(), "DBAC")

    def test_ignores_projects_the_user_cannot_see(self):
        stranger = User.objects.create_user("stranger", password="pass12345")
        hidden = Project.objects.create(name="H", owner=stranger)
        self.assertEqual(self.reorder([hidden.pk, 99999, self.a.pk]), 200)
        hidden.refresh_from_db()
        self.assertEqual(hidden.sort_order, 0)

    def test_rejects_anything_but_a_list_of_ids(self):
        self.assertEqual(self.reorder("nonsense"), 400)
        self.assertEqual(self.reorder(None), 400)
        self.assertEqual(self.names(), "CBA")

    def test_moving_to_another_section(self):
        ids = [self.a.pk, self.b.pk]
        self.assertEqual(self.reorder(ids, sections={self.a.pk: "program"}), 200)
        self.assertEqual(self.reorder(ids), 200)  # leaves sections alone
        self.assertEqual(self.reorder(ids, sections={self.b.pk: "nonsense"}), 400)
        self.assertEqual(self.reorder(ids, sections=["nonsense"]), 400)
        self.a.refresh_from_db()
        self.b.refresh_from_db()
        self.assertEqual((self.a.section, self.b.section), ("program", ""))

    def test_section_via_api_and_export(self):
        url = f"/api/projects/{self.a.pk}/"

        def patch(value):
            return self.client.patch(
                url, data={"section": value}, content_type="application/json"
            ).status_code

        self.assertEqual(patch("transitions"), 200)
        self.assertEqual(patch("nonsense"), 400)
        exported = self.client.get(reverse("projects:portfolio_export_json")).json()
        self.assertEqual(patch(""), 200)
        for expected in ("transitions", "transitions"):
            response = self.client.post(
                reverse("projects:board_import"),
                data=exported,
                content_type="application/json",
            )
            self.assertEqual(response.status_code, 200)
            self.a.refresh_from_db()
            self.assertEqual(self.a.section, expected)
            for project in exported["projects"]:  # as in older files
                project.pop("section", None)

    def test_order_survives_export_and_import(self):
        self.reorder([self.b.pk, self.a.pk, self.c.pk])
        exported = self.client.get(reverse("projects:portfolio_export_json")).json()
        self.reorder([self.c.pk, self.b.pk, self.a.pk])
        self.client.post(
            reverse("projects:board_import"),
            data=exported,
            content_type="application/json",
        )
        self.assertEqual(self.names(), "BAC")


class HtmlExportTests(TestCase):
    """The view-only copy of the board in a single HTML file."""

    def setUp(self):
        self.owner = User.objects.create_user("owner", password="pass12345")
        self.project = self.make_project("Mine </script><b>", self.owner)
        self.other = self.make_project("Other", self.owner)
        TaskTransition.objects.create(
            project=self.project,
            from_task=self.project.tasks.get(),
            to_task=self.other.tasks.get(),
            on_date=datetime.date(2026, 7, 2),
        )
        self.client.login(username="owner", password="pass12345")

    def make_project(self, name, owner):
        project = Project.objects.create(name=name, owner=owner)
        Task.objects.create(
            project=project,
            name=f"{name} task",
            start_date=datetime.date(2026, 7, 1),
            duration=3,
        )
        return project

    def export(self, url):
        response = self.client.get(url)
        self.assertEqual(response.status_code, 200)
        self.assertIn(".html", response["Content-Disposition"])
        body = response.content.decode()
        # A stray closing tag in the script or data would cut it short.
        self.assertEqual(body.count("<script"), body.count("</script>") + 1)
        self.assertNotIn("csrfmiddlewaretoken", body)
        data = re.search(r'<script id="board-data"[^>]*>(.*?)</script>', body, re.S)
        return json.loads(data[1])

    def test_portfolio_has_every_visible_project_and_no_others(self):
        stranger = User.objects.create_user("stranger", password="pass12345")
        self.make_project("Hidden", stranger)
        data = self.export(reverse("projects:portfolio_export_html"))
        names = {p["name"] for p in data["projects"]}
        self.assertEqual(names, {self.project.name, "Other"})
        self.assertEqual(len(data["tasks"]), 2)
        self.assertEqual(len(data["transitions"]), 1)
        self.assertEqual(data["can_edit"], {})

    def test_project_export_has_only_that_project(self):
        url = reverse("projects:project_export_html", args=[self.project.pk])
        data = self.export(url)
        self.assertEqual([p["name"] for p in data["projects"]], [self.project.name])
        self.assertEqual(len(data["tasks"]), 1)
        self.assertEqual(data["transitions"], [])

    def test_outsider_cannot_export_a_project(self):
        User.objects.create_user("outsider", password="pass12345")
        self.client.login(username="outsider", password="pass12345")
        url = reverse("projects:project_export_html", args=[self.project.pk])
        self.assertEqual(self.client.get(url).status_code, 404)

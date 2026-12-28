from io import StringIO

from django.contrib.auth import get_user_model
from django.core.management import CommandError, call_command
from django.test import TestCase, override_settings

from gantt.models import Task
from projects.models import Project

User = get_user_model()


class CreateTestUserTests(TestCase):
    @override_settings(DEBUG=True)
    def test_creates_working_superuser(self):
        call_command("create_test_user", stdout=StringIO())

        self.assertTrue(User.objects.get(username="test").is_superuser)
        self.assertTrue(self.client.login(username="test", password="test"))

    @override_settings(DEBUG=True)
    def test_leaves_existing_user_alone(self):
        User.objects.create_user(username="test", password="something-else")

        call_command("create_test_user", stdout=StringIO())

        user = User.objects.get(username="test")
        self.assertTrue(user.check_password("something-else"))
        self.assertFalse(user.is_superuser)

    @override_settings(DEBUG=True)
    def test_loads_example_projects_once(self):
        call_command("create_test_user", stdout=StringIO())

        projects = Project.objects.filter(owner__username="test")
        self.assertEqual(projects.count(), 3)
        self.assertTrue(all(p.tasks.exists() for p in projects))

        task = Task.objects.first()
        Task.objects.filter(pk=task.pk).update(name="My edit")
        task_count = Task.objects.count()
        call_command("create_test_user", stdout=StringIO())

        self.assertEqual(Project.objects.count(), 3)
        self.assertEqual(Task.objects.count(), task_count)
        self.assertTrue(Task.objects.filter(name="My edit").exists())

    @override_settings(DEBUG=False)
    def test_refuses_when_debug_is_off(self):
        with self.assertRaises(CommandError):
            call_command("create_test_user", stdout=StringIO())

        self.assertFalse(User.objects.exists())

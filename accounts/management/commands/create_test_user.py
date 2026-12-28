"""Create the default local-development login (test / test) with example projects."""

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import BaseCommand, CommandError

USERNAME = "test"
PASSWORD = "test"


class Command(BaseCommand):
    help = (
        "Create the default development superuser (test / test) if it doesn't "
        "exist, and load the example projects for it. Projects that already have "
        "tasks are left alone. Refuses to run unless DEBUG is on, since the "
        "password is public."
    )

    def handle(self, *args, **options):
        if not settings.DEBUG:
            raise CommandError(
                "create_test_user is for local development only (DEBUG is off)."
            )

        User = get_user_model()
        if User.objects.filter(username=USERNAME).exists():
            self.stdout.write(f"User '{USERNAME}' already exists; leaving it as is.")
        else:
            # create_superuser() skips AUTH_PASSWORD_VALIDATORS, which would
            # otherwise reject a password this weak.
            User.objects.create_superuser(username=USERNAME, password=PASSWORD)
            self.stdout.write(
                self.style.SUCCESS(f"Created superuser '{USERNAME}' / '{PASSWORD}'.")
            )

        call_command(
            "seed_demo_data", owner=USERNAME, stdout=self.stdout, stderr=self.stderr
        )

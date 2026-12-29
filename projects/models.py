"""Domain models for the projects app: a Project (the top-level container that
gantt tasks belong to) and ProjectMembership (the join table that grants a
user access to a project)."""

from decimal import Decimal

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models
from django.urls import reverse


def project_dates_error(start_date, end_date):
    """Why these can't be a project's own dates, or None if they can."""
    if (start_date is None) != (end_date is None):
        return "Enter both a start and an end date, or leave both blank."
    if start_date is not None and end_date < start_date:
        return "The end date can't be before the start date."
    return None


class Project(models.Model):
    """A roadmap/gantt project. Owns tasks (see gantt.models.Task) and has an
    owner plus zero or more members (via ProjectMembership) who may view or
    edit it. It can have its own dates and funding amount, so it's usable before
    it has any tasks; ``budget`` is the total of that amount and its tasks."""

    class Status(models.TextChoices):
        ACTIVE = "active", "Active"
        ON_HOLD = "on_hold", "On hold"
        COMPLETED = "completed", "Completed"
        ARCHIVED = "archived", "Archived"

    class FundingType(models.TextChoices):
        OBLIGATED = "obligated", "Obligated"
        ALLOCATED = "allocated", "Allocated"
        UNFUNDED = "unfunded", "Unfunded"
        LEVERAGED = "leveraged", "Leveraged"

    class Section(models.TextChoices):
        """Which part of the roadmap a project is in, from top to bottom (the
        same order as SECTIONS in board.js). Blank = not placed yet."""

        TRANSITIONS = "transitions", "Transitions"
        PROGRAM = "program", "Program"
        LEVERAGED_TECHNOLOGY = "leveraged_technology", "Leveraged Technology"

    name = models.CharField(max_length=200)
    description = models.TextField(blank=True)
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="owned_projects",
    )
    members = models.ManyToManyField(
        settings.AUTH_USER_MODEL,
        through="ProjectMembership",
        related_name="projects",
    )
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.ACTIVE
    )
    color = models.CharField(max_length=7, default="#3C6E9E", blank=True)
    # The planned dates. Both or neither; blank means they follow the tasks.
    start_date = models.DateField(null=True, blank=True)
    end_date = models.DateField(null=True, blank=True)
    own_budget = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        default=0,
        blank=True,
        help_text="Funding entered on the project itself; 0 means it's the sum of its tasks.",
    )
    funding_type = models.CharField(
        max_length=20,
        choices=FundingType.choices,
        default=FundingType.ALLOCATED,
        help_text="Whether the project's own funding is obligated, allocated, unfunded or leveraged.",
    )
    section = models.CharField(
        max_length=30, choices=Section.choices, default="", blank=True
    )
    # Position within its section, set by dragging. New projects keep 0, which puts
    # them at the top, newest first. Shared by everyone who can see the project.
    sort_order = models.PositiveIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["sort_order", "-created_at"]

    def __str__(self):
        return self.name

    def clean(self):
        error = project_dates_error(self.start_date, self.end_date)
        if error:
            raise ValidationError(error)

    def get_absolute_url(self):
        return reverse("projects:board") + f"?project={self.pk}"

    @property
    def budget(self):
        """Total budget: obligated plus allocated money. Unfunded and leveraged
        (someone else's) money isn't part of it.

        The project and any task can have their own amount. One with (sub)tasks
        counts what they add up to, plus whatever is left of its own amount
        under its own funding type. If they exceed its amount, only they count.
        (Same rule as withOwnMoney in board.js.)"""
        children = {}
        for task in self.tasks.only("parent_id", "budget", "funding_type"):
            children.setdefault(task.parent_id, []).append(task)

        def money(parent_id, amount, funding_type):
            """(money in the budget, money outside it) for something with this
            amount of its own and these tasks under it."""
            inside = outside = Decimal(0)
            for child in children.get(parent_id, []):
                child_inside, child_outside = money(
                    child.pk, child.budget, child.funding_type
                )
                inside += child_inside
                outside += child_outside
            rest = max(amount - inside - outside, Decimal(0))
            if funding_type in (
                self.FundingType.UNFUNDED,
                self.FundingType.LEVERAGED,
            ):
                return inside, outside + rest
            return inside + rest, outside

        # Top-level tasks have no parent, so they're the ones under None.
        return money(None, Decimal(self.own_budget), self.funding_type)[0]


class ProjectMembership(models.Model):
    """Grants a user access to a project with a given role. Existence of a
    membership row (or being the owner) is what user_can_view_project/
    user_can_edit_project in permissions.py check for."""

    class Role(models.TextChoices):
        MEMBER = "member", "Member"
        VIEWER = "viewer", "Viewer"

    project = models.ForeignKey(
        Project, on_delete=models.CASCADE, related_name="memberships"
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="project_memberships",
    )
    role = models.CharField(max_length=20, choices=Role.choices, default=Role.MEMBER)
    added_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["project", "user"], name="unique_project_membership"
            )
        ]

    def __str__(self):
        return f"{self.user} on {self.project} ({self.role})"

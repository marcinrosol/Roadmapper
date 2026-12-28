from django.db import migrations, models


def split_to_single_type(apps, schema_editor):
    """A task now has one funding type for its whole budget. Where a percentage
    split was recorded, keep the largest share's type, preferring the less
    certain one on a tie so funding is never overstated."""
    Task = apps.get_model("gantt", "Task")
    recorded = Task.objects.exclude(obligated_pct=None).exclude(allocated_pct=None)
    for task in recorded:
        shares = [
            (100 - task.obligated_pct - task.allocated_pct, "unfunded"),
            (task.allocated_pct, "allocated"),
            (task.obligated_pct, "obligated"),
        ]
        task.funding_type = max(shares, key=lambda share: share[0])[1]
        task.save(update_fields=["funding_type"])


def estimate_to_allocated(apps, schema_editor):
    """Estimates are no longer a separate figure: allocated money covers that.
    Where a task had only an estimate, make it the task's (allocated) amount."""
    Task = apps.get_model("gantt", "Task")
    Task.objects.filter(budget=0, estimated_budget__gt=0).update(
        budget=models.F("estimated_budget"), funding_type="allocated"
    )


class Migration(migrations.Migration):

    dependencies = [
        ("gantt", "0008_task_funding_split"),
    ]

    operations = [
        # Existing budgets counted toward the total, which is now obligated +
        # allocated; "allocated" keeps totals unchanged without claiming more.
        migrations.AddField(
            model_name="task",
            name="funding_type",
            field=models.CharField(
                choices=[
                    ("obligated", "Obligated"),
                    ("allocated", "Allocated"),
                    ("unfunded", "Unfunded"),
                ],
                default="allocated",
                help_text="Whether the task's budget is obligated, allocated or unfunded.",
                max_length=20,
            ),
        ),
        migrations.RunPython(split_to_single_type, migrations.RunPython.noop),
        migrations.RunPython(estimate_to_allocated, migrations.RunPython.noop),
        migrations.RemoveField(model_name="task", name="obligated_pct"),
        migrations.RemoveField(model_name="task", name="allocated_pct"),
    ]

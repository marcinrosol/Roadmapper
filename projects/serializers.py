"""Serializers for exposing Project data to the board frontend and REST API."""

from rest_framework import serializers

from .models import Project, project_dates_error


class ProjectBoardSerializer(serializers.ModelSerializer):
    """Project representation used on the gantt board and by the REST API.
    Adds owner_name (display convenience, avoids a frontend lookup by id) and
    exposes budget, the computed total, alongside own_budget, the amount
    entered on the project itself."""

    owner_name = serializers.CharField(source="owner.username", read_only=True)

    class Meta:
        model = Project
        fields = [
            "id",
            "name",
            "owner",
            "owner_name",
            "status",
            "start_date",
            "end_date",
            "budget",
            "own_budget",
            "funding_type",
            "color",
            "section",
        ]
        # owner defaults to the requesting user on create (see ProjectViewSet
        # .perform_create), so it must not be required from the client.
        extra_kwargs = {"owner": {"required": False}}

    def validate(self, attrs):
        # On a partial update, a date that wasn't sent keeps its saved value.
        error = project_dates_error(
            attrs.get("start_date", getattr(self.instance, "start_date", None)),
            attrs.get("end_date", getattr(self.instance, "end_date", None)),
        )
        if error:
            raise serializers.ValidationError(error)
        return attrs

import pytest
from django.templatetags.static import static
from django.urls import reverse

from accounts.models import Role, User
from services.sql_workspace import WorkspaceError, execute_sql


@pytest.mark.django_db
def test_workspace_access_and_navigation(client):
    url = reverse("sql-workspace")
    query_url = reverse("workspace-query")
    assert client.post(query_url, {"sql": "SELECT 1"}, content_type="application/json").status_code == 302
    assert client.get(url).status_code == 302
    assert client.post(url, {"sql": "CREATE TABLE private (id)"}).status_code == 302
    assert b'href="/workspace/"' not in client.get(reverse("home")).content

    for role in (Role.TEACHER, Role.EDITOR, Role.EXPERT):
        user = User.objects.create_user(f"{role}@example.org", role=role, is_staff=True)
        client.force_login(user)
        assert client.post(query_url, {"sql": "SELECT 1"}, content_type="application/json").status_code == 403
        assert client.get(url).status_code == 403
        assert client.post(url, {"sql": "CREATE TABLE private (id)"}).status_code == 403
        assert b'href="/workspace/"' not in client.get(reverse("home")).content
    admin = User.objects.create_user("admin@example.org", role=Role.ADMIN)
    client.force_login(admin)
    assert b'href="/workspace/"' in client.get(reverse("home")).content
    response = client.get(url)
    assert response.status_code == 200
    assert "no-store" in response["Cache-Control"]
    assert static("workspace/editor.css").encode() in response.content
    assert static("workspace/editor.js").encode() in response.content


@pytest.mark.parametrize("script", ["", " ", "SELECT" * 5000, "SELECT chr(0)\0"])
def test_invalid_script(script):
    with pytest.raises(WorkspaceError):
        execute_sql(script)

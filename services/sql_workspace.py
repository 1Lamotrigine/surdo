"""Консоль PostgreSQL с отдельной ролью подключения."""

import hashlib
import hmac
import os
from time import monotonic

import psycopg
import sqlparse
from django.conf import settings
from django.db import connection
from psycopg import sql

MAX_SQL_CHARS = 20000


class WorkspaceError(ValueError):
    pass


def _params():
    db = connection.settings_dict
    if connection.vendor != "postgresql":
        raise WorkspaceError("Для Workspace требуется подключение PostgreSQL.")
    return dict(
        dbname=db["NAME"],
        host=db["HOST"] or None,
        port=db["PORT"] or None,
        user=db["USER"],
        password=db["PASSWORD"],
        connect_timeout=4,
    )


def _password():
    return hmac.new(
        settings.SECRET_KEY.encode(), b"sql-workspace-pg-v1", hashlib.sha256
    ).hexdigest()


def provision():
    if os.environ.get("WORKSPACE_DATABASE_URL"):
        return
    with psycopg.connect(**_params()) as db:
        db.execute("SELECT pg_advisory_xact_lock(46239111)")
        exists = db.execute("SELECT 1 FROM pg_roles WHERE rolname='gesture_workspace'").fetchone()
        action = sql.SQL("ALTER") if exists else sql.SQL("CREATE")
        db.execute(
            sql.SQL(
                "{} ROLE gesture_workspace LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD {}"
            ).format(action, sql.Literal(_password()))
        )
        db.execute("CREATE SCHEMA IF NOT EXISTS workspace AUTHORIZATION gesture_workspace")
        db.execute("GRANT USAGE ON SCHEMA public TO gesture_workspace")
        tables = db.execute("""SELECT tablename FROM pg_tables WHERE schemaname='public'
            AND split_part(tablename,'_',1) IN ('dictionary','rooms','pipeline')""").fetchall()
        for (name,) in tables:
            db.execute(
                sql.SQL(
                    "GRANT SELECT, INSERT, UPDATE, DELETE ON public.{} TO gesture_workspace"
                ).format(sql.Identifier(name))
            )
        for (name,) in db.execute("""SELECT sequencename FROM pg_sequences WHERE schemaname='public'
            AND split_part(sequencename,'_',1) IN ('dictionary','rooms','pipeline')""").fetchall():
            db.execute(
                sql.SQL("GRANT USAGE ON SEQUENCE public.{} TO gesture_workspace").format(
                    sql.Identifier(name)
                )
            )


def _connect():
    url = os.environ.get("WORKSPACE_DATABASE_URL")
    params = {} if url else {**_params(), "user": "gesture_workspace", "password": _password()}
    return psycopg.connect(
        url or "",
        **params,
        options="-c search_path=workspace,public -c statement_timeout=5000 -c lock_timeout=1500",
    )


def execute_sql(script, mode="execute", params=None):
    if (
        not isinstance(script, str)
        or not script.strip()
        or len(script) > MAX_SQL_CHARS
        or "\0" in script
    ):
        raise WorkspaceError("Проверьте длину и содержимое запроса.")
    if mode not in {"records", "execute", "preview", "explain", "analyze"}:
        raise WorkspaceError("Неизвестный режим выполнения.")
    started = monotonic()
    results = []
    messages = []
    with _connect() as db, psycopg.RawCursor(db) as cur:
        if mode == "records":
            cur.execute(script, params or (), prepare=True)
            names = [field.name for field in cur.description or ()]
            return {
                "rows": [dict(zip(names, row, strict=True)) for row in cur.fetchmany(2000)]
                if names
                else [],
                "affectedRows": cur.rowcount,
            }
        db.add_notice_handler(lambda notice: messages.append(str(notice.message_primary)))
        statements = [script]
        if mode == "preview":
            statements = sqlparse.split(script)
            for statement in statements:
                head = sqlparse.format(statement, strip_comments=True).strip().split()
                if not head or head[0].upper() not in {
                    "SELECT",
                    "WITH",
                    "VALUES",
                    "TABLE",
                    "INSERT",
                    "UPDATE",
                    "DELETE",
                    "MERGE",
                    "CREATE",
                    "ALTER",
                    "DROP",
                    "TRUNCATE",
                }:
                    raise WorkspaceError(
                        "Режим отката допускает запросы к данным и изменения схемы без команд управления транзакцией."
                    )
        elif mode in {"explain", "analyze"}:
            options = "ANALYZE, BUFFERS" if mode == "analyze" else "VERBOSE, COSTS"
            statements = [f"EXPLAIN (FORMAT JSON, {options}) " + script]
        for statement in statements:
            cur.execute(statement, prepare=True if mode != "execute" else None)
            while True:
                result = cur.pgresult
                fields = [
                    dict(
                        name=f.name,
                        dataTypeID=f.type_code,
                        tableID=result.ftable(i),
                        columnID=result.ftablecol(i),
                    )
                    for i, f in enumerate(cur.description or ())
                ]
                count = result.ntuples
                rows = []
                for i in range(min(count, 2000)):
                    row = [result.get_value(i, j) for j in range(len(fields))]
                    rows.append(
                        [v.decode("utf8", "replace") if v is not None else None for v in row]
                    )
                results.append(
                    dict(
                        fields=fields,
                        rows=rows,
                        rowCount=count,
                        command=cur.statusmessage,
                        truncated=count > 2000,
                    )
                )
                messages.append(cur.statusmessage)
                if not cur.nextset():
                    break
        if mode == "preview":
            db.rollback()
    return dict(
        results=results,
        messages=messages,
        mode=mode,
        rolledBack=mode == "preview",
        duration=round((monotonic() - started) * 1000),
    )

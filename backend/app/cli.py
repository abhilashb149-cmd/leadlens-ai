"""Admin CLI. Usage:
  python -m app.cli create-admin --email admin@x.com --name "Admin"   (password read from LEADLENS_ADMIN_PASSWORD or prompt)
  python -m app.cli create-ism --email ism@x.com --name "ISM" [--sf-name "SF Name"]
  python -m app.cli seed-demo     (synthetic demo data for local evaluation only)
"""
import argparse
import getpass
import os
import sys

from sqlalchemy import select

from .db import SessionLocal
from .models import Role, User
from .security import hash_password


def _pw():
    return os.getenv("LEADLENS_ADMIN_PASSWORD") or getpass.getpass("Password: ")


def main(argv=None):
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    for c in ("create-admin", "create-ism"):
        s = sub.add_parser(c)
        s.add_argument("--email", required=True)
        s.add_argument("--name", required=True)
        s.add_argument("--sf-name")
    sub.add_parser("seed-demo")
    a = p.parse_args(argv)
    with SessionLocal() as db:
        if a.cmd == "seed-demo":
            from .demo import seed
            print(seed(db))
            return 0
        role = Role.admin.value if a.cmd == "create-admin" else Role.ism.value
        if role == Role.admin.value and db.scalar(select(User).where(User.role == Role.admin.value)):
            print("An Admin already exists. LeadLens allows exactly one Admin.", file=sys.stderr)
            return 1
        if db.scalar(select(User).where(User.email == a.email.lower())):
            print("User exists", file=sys.stderr)
            return 1
        db.add(User(email=a.email.lower(), full_name=a.name, role=role, password_hash=hash_password(_pw()),
                    sf_user_name=a.sf_name))
        db.commit()
        print(f"Created {role} {a.email}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

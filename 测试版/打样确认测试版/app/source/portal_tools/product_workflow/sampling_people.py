"""Who may hold which sampling duty.

A case names three handlers: 业务部门, 我方 QA and 采购跟单员. Each may only be picked from the
matching portal department, and one person holds at most one of the three. QC staff are not case
handlers: they share the signed-sample ledger and are recognised by "QC" in their job title
(岗位说明), because QA and QC both sit in the 质检 department.
"""

ROLE_DEPARTMENTS = {"business": "sales", "qa": "quality", "purchase": "purchase"}
DEPARTMENT_NAMES = {"sales": "营销", "quality": "质检", "purchase": "采购"}


def department_of(user):
    return str((user or {}).get("department_id") or "").strip().lower()


def is_qc(user):
    return "QC" in str((user or {}).get("job_title") or "").upper()


def role_pools(users):
    """{role: set(user ids)} for active internal users; QC staff appear in none."""
    pools = {role: set() for role in ROLE_DEPARTMENTS}
    for user in users:
        if is_qc(user):
            continue
        for role, department in ROLE_DEPARTMENTS.items():
            if department_of(user) == department:
                pools[role].add(user["id"])
    return pools


def can_create(user, pools):
    """Admins may file a case for colleagues; everyone else must be able to hold one of the duties."""
    return user.get("role") == "admin" or any(user["id"] in ids for ids in pools.values())

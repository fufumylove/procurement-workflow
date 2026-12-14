"""The seven test people of the 打样确认 test kit, each on a local port of their own (no login).

Named by duty and number (业务1, QA1, …), never made-up personal names. Handlers come from their departments:
业务 sales, 我方 QA quality, 采购 purchase. QC1 sits in quality too but carries "QC" in the job title, so QC
holds no case duty and works from the 签样库.
"""
from typing import NamedTuple


class Role(NamedTuple):
    key: str
    offset: int
    user_id: int
    display_name: str
    duty: str
    admin: bool
    landing: str


SAMPLING = "/product-workflow/sampling"
ROLES = [
    Role("business", 1, 201, "业务1", "业务部门：登记打样通知、核对买手样、送检、签样入库", False, SAMPLING + "?view=todo"),
    Role("qa", 2, 202, "QA1", "我方 QA：Checklist、QA 样、签样、DSS 归档、有效期", False, SAMPLING + "?view=todo"),
    Role("purchase", 3, 203, "采购1", "采购跟单员：Spec、交付测试样、采购签样", False, SAMPLING + "?view=todo"),
    Role("qc", 4, 204, "QC1", "QC：在签样库登记领用和归还", False, SAMPLING + "?view=stock"),
    Role("admin", 0, 200, "管理员1", "管理员：看全部案件，能删除、恢复、更换经办人", True, SAMPLING),
    Role("outsider", 5, 205, "业务2", "没参与演练单的业务同事，用来看别人的单看不到", False, SAMPLING),
    Role("purchase2", 6, 206, "采购2", "第二位采购跟单员，用来试「更换经办人」", False, SAMPLING),
]
BY_KEY = {role.key: role for role in ROLES}
CASE_ROLES = {"business": 201, "qa": 202, "purchase": 203}
DEPARTMENTS = {"business": "sales", "qa": "quality", "purchase": "purchase", "qc": "quality", "admin": "data",
               "outsider": "sales", "purchase2": "purchase"}
JOB_TITLES = {"qc": "QC 验货"}
HUB_OFFSET = 9


def user(role):
    return {"id": role.user_id, "username": role.display_name, "display_name": role.display_name,
            "role": "admin" if role.admin else "user", "account_type": "internal", "is_active": True,
            "department_id": DEPARTMENTS[role.key], "job_title": JOB_TITLES.get(role.key, "")}


USERS = [user(role) for role in ROLES]

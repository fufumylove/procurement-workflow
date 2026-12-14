"""Choose the rules for a sampling case; unmarked cases predate version 2.

Version 3 (11 December walkthroughs) replaced version 2: the store moves every V2 case onto it once.
"""
from . import sampling_flow, sampling_flow_v2, sampling_flow_v3
from .service import Rejected

CURRENT_VERSION = 3
RULES = {1: sampling_flow, 2: sampling_flow_v2, CURRENT_VERSION: sampling_flow_v3}


def version_of(record):
    version = record.get("workflow_version", 1)
    if type(version) is not int or version not in RULES:
        raise Rejected("此工作站暂不支持该单据的流程版本，请更新后再办理。", 409)
    return version


def rules_for(record):
    return RULES[version_of(record)]

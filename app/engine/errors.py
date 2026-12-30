"""执行引擎异常类型。"""


class NodeError(Exception):
    """节点执行失败（可读错误信息）。"""


class StopRun(Exception):
    """用户请求停止。"""


class StopAfter(Exception):
    """运行到指定节点后停止（调试用）。"""


class SkipIteration(Exception):
    """跳过当前列表循环项的剩余步骤（筛选节点的「不匹配则跳过」）。"""

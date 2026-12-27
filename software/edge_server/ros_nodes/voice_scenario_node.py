"""兼容入口：v3 的 ``voice_scenario_node`` 已重构为通用 ``scenario_node``。

**[DEPRECATED 兼容别名｜计划 2027-06-30 删除]**
保留这个模块和同名 executable，避免已有 launch/systemd/部署脚本失效；
实现全部在 :mod:`ros_nodes.scenario_node`，不要把它作为新主入口。
"""

from __future__ import annotations

from ros_nodes.scenario_node import ScenarioNode, main

# 旧代码/测试可能按类名导入。
VoiceScenarioNode = ScenarioNode

__all__ = ["ScenarioNode", "VoiceScenarioNode", "main"]


if __name__ == "__main__":
    main()

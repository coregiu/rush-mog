string task_id
string target
string intent
float64 value
float64 confidence
bool reverse_request

# --- SLAM / navigation / object-search extension (v2) ---
# task_type: vla / map / search / navigate / return_home / explore
string task_type
# 目标物体标签（search 任务），例如 cup / bottle / person
string object_label
float64 goal_x
float64 goal_y
float64 goal_yaw
string waypoint

# --- VLA arm command (hybrid / joint) ---
# 与底盘意图同一帧到达：base 走 /cmd_vel_raw，机械臂走 /arm/trajectory。
# arm_joint_names 与 arm_positions 必须等长；为空表示本帧不更新机械臂。
string[] arm_joint_names
float64[] arm_positions

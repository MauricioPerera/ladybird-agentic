"""Cross-check every declared tool with native C++ and its reviewed behavior."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import unittest

from knowledge.checks.test_catalog import WEB, GUEST
from knowledge.checks.test_sources import MAP, NATIVE, ROOT, read_git


MCP = "Libraries/LibMCP/MCPServer.cpp"
APP = "Libraries/LibWebView/Application.cpp"
URL = "https://github.com/MauricioPerera/ladybird-agentic/blob/" + NATIVE + "/"
DOCUMENT = MAP / "architecture/operaciones.md"

# C++ dispatch and application ranges, delegate, three behavioral witnesses, reviewed entry.
EXPECTED = {
    "list_tabs": (2223, 2231, 7684, 7708, "list_allowed_tabs",
        ('is_view_mcp_eligible', 'list_allowed_tabs', 'tabs'),
        "7d12f75ec7e224b9d72ccf26e90d1bf06beb3bbc65a30bce4ed0543a80845ff9"),
    "get_active_tab": (2233, 2243, 7710, 7727, "active_allowed_tab",
        ('is_view_mcp_eligible', 'active_allowed_tab', 'reason'),
        "b8c6f4af82fc7ad1ede2c924bedaed0f69a8571593e8ef4ced4d76b0dd48c114"),
    "list_containers": (2245, 2276, 7859, 7895, "list_containers",
        ('mcp_container_is_allowed_by_policy', 'ephemeral_default', 'blocked'),
        "94c6ad225516c4cac45536b15c821444fcb988b7c7ae53806e62221db02d9cfe"),
    "create_container": (2278, 2290, 7897, 7938, "create_container_tool",
        ('mcp_container_policy_mode', 'created', 'Container store is unavailable'),
        "d8aa4ad94f87ed88fc946d34fab4ef2e95e7ad98795f24c66edffa619c52320b"),
    "open_tab": (2292, 2303, 7940, 8072, "open_tab",
        ('validate_mcp_url', 'tab_id', 'Maximum concurrent MCP tabs'),
        "05b45176fe6e865b365b43d4cc8305c1bddcfa59e0c207ebbcbf925def657c95"),
    "migrate_tab_container": (2305, 2322, 8114, 8338, "migrate_tab_container",
        ('check_mcp_mutation_allowed', 'source_tab_closed', 'Source tab URL'),
        "67de78567daa108097cf84cb72c9d3c72f110bf59431674c6dbb57eb074f3b62"),
    "switch_tab": (2324, 2330, 8074, 8092, "switch_tab",
        ('find_allowed_mcp_view', 'switched', 'mcp_denied_message'),
        "5f35693fd641c9ac4e9e4759c0fbc0443b9f511f4b86a97f9641662a4dbf174a"),
    "close_tab": (2332, 2338, 8094, 8112, "close_tab",
        ('check_mcp_mutation_allowed', 'force_close', 'mcp_denied_message'),
        "bb8cdf56c67e9395cfebb645679d444acc63526a599bc7ba21c88ef2052949b4"),
    "navigate": (2340, 2348, 8340, 8402, "navigate_tab",
        ('authorize_mcp_navigation', 'same_document', 'validate_mcp_url'),
        "6c9827be472b1ca95046d506c7c58855261f51f703144df1dbb7ba1993a417ec"),
    "reload": (2350, 2357, 8404, 8427, "reload_tab",
        ('check_mcp_mutation_allowed', 'reloading', 'mcp_denied_message'),
        "733ab8e8df44133fb6a954459585c05f077bac3952e17343bfb2d89b94bf1ae5"),
    "go_back": (2359, 2365, 8429, 8441, "go_back",
        ('traverse_mcp_history', '-1, "navigate back"', 'mcp_error_result'),
        "2cb0b89a71a00a5d3b704ccbc98fef545e5d284e39c77cf387fdb7ac28a989d5"),
    "go_forward": (2367, 2373, 8443, 8455, "go_forward",
        ('traverse_mcp_history', '1, "navigate forward"', 'mcp_error_result'),
        "aba82a2032484bfe45755e22614b43a27c9e252dac45bb4093a26b893ba11822"),
    "get_accessibility_tree": (2375, 2381, 8459, 8495, "get_accessibility_tree",
        ('check_mcp_read_allowed', 'finish_mcp_tree_wait', 'Timed out waiting for accessibility tree'),
        "33e82b93806d32015ef5971d7156c29c9f9bc20a13e619165a14a0c128bc3374"),
    "get_dom_tree": (2383, 2389, 8497, 8535, "get_dom_tree",
        ('check_mcp_read_allowed', 'scrub_mcp_tool_result', 'Timed out waiting for DOM tree'),
        "f66c5230ffbdab4f015d5d7fd7010cb3d075bb38ec63be8a439634f31902a460"),
    "get_page_source": (2391, 2397, 8537, 8571, "get_page_source",
        ('check_mcp_read_allowed', 'framed_source', 'mcp_vault_quarantine_message'),
        "3fc0d531befdcd158942f95cfe4b22b1d34d016a51fed0fee9230eafe68237ba"),
    "find_elements": (2399, 2407, 8573, 8611, "find_elements",
        ('check_mcp_read_allowed', 'elements', 'Missing required parameters'),
        "ee2d88331af2ca05f092768b9d8f602d79b484fec1a25de38af79bc2e65c0b5f"),
    "click": (2420, 2443, 10174, 10368, "click_element",
        ('check_mcp_mutation_allowed', 'clicked', "click 'button' must"),
        "6cb6edefda5a7a409405e3748dbb68fe1d5b4ef3311ea564fbf254c0c6f57984"),
    "type_text": (2445, 2458, 10370, 10506, "type_text",
        ('check_mcp_mutation_allowed', 'perform_mcp_keyboard_text', 'Matched element response missing'),
        "20349e38fd40447981657535aa4ee082f1e9d5c56bfdf5352e269cb68c7f5ef5"),
    "get_page_snapshot": (2460, 2470, 10547, 10909, "get_page_snapshot",
        ('check_mcp_read_allowed', 'diff_baseline_reset', 'mcp_vault_quarantine_message'),
        "11f00dd0e61d97c087060c94fbe13c0ad8756c99ed551a0d963f33c879297134"),
    "get_page_markdown": (2472, 2483, 11137, 11180, "get_page_markdown",
        ('check_mcp_read_allowed', 'mcp_page_markdown_js', 'mcp_vault_quarantine_message'),
        "413d755a58a7a31c0b938a7048fc2b87d7d2dd64dc57a33b227e178667dd047b"),
    "press_key": (2485, 2493, 11182, 11251, "press_key",
        ('check_mcp_mutation_allowed', 'pressed', 'Missing required parameters'),
        "503b0a5ef17b5a5e5275ff584bfb6d0575f23bd48483fc7eebd99aa99fa2b635"),
    "scroll": (2495, 2503, 11253, 11308, "scroll_page",
        ('check_mcp_mutation_allowed', 'scrolled', 'res.error'),
        "80acef916b0f504c3dfa938aa56b3855bd13ae98e107d73effde95562e6d94e4"),
    "wheel": (2505, 2521, 11310, 11376, "wheel",
        ('validate_mcp_view_visible', 'wheeled', 'wheel requires non-zero'),
        "b7956584025e410873f516fbc95ceb02ccce67bd4057103185c3a4f68eab6cb2"),
    "hover": (2523, 2538, 11378, 11450, "hover_element",
        ('check_mcp_mutation_allowed', 'hovered', 'hover requires'),
        "af607efc851330caec43403032eb28bd91fe7ebfc63ee11801b6d97f6d00e46a"),
    "drag": (2540, 2571, 11452, 11643, "drag",
        ('validate_mcp_view_visible', 'dragged', 'drag requires source'),
        "b7771b3368f36fa6fe07cfb31cff8e9b5eeeabea49f8136136f09658d12bc877"),
    "upload_file": (2573, 2600, 11832, 12038, "upload_file",
        ('request_mcp_user_approval', 'file_count', 'upload_file requires'),
        "c23dd8e3f9a77091b3b62538591d357fa14e48791540499783600584c3578c1a"),
    "list_upload_files": (2602, 2605, 12040, 12089, "list_upload_files",
        ('is_directory', 'upload_directory', 'is_link'),
        "b7d1335953df1cf88abac0ce23b7ecc03ef9db747cd8823175ed0bf8de27d34d"),
    "select_option": (2607, 2616, 12091, 12142, "select_option",
        ('check_mcp_mutation_allowed', 'selected_index', 'No matching <option>'),
        "7e2a3e80bbb2252231b5c5f9a66eaa2cd94cf9a14492141d732ed977781f6f15"),
    "wait_for": (2618, 2625, 12144, 12283, "wait_for",
        ('check_mcp_read_allowed', 'poll_mcp_condition_wait', 'Provide at least one'),
        "597f899c5dc0c169b763813241d1dd17e42d82143a2306066b7808697702f2c7"),
    "list_notifications": (2627, 2644, 12429, 12499, "list_notifications",
        ('is_mcp_notification_origin_allowed', 'remove_all_matching(matches)', 'mcp_vault_quarantine_message'),
        "7a4943b6c19f2b3edc312f99bac55a40de2e5c37d1836d8d4bdbfe221feb0ab2"),
    "wait_for_notification": (2646, 2679, 12501, 12542, "wait_for_notification",
        ('check_mcp_read_allowed', 'm_mcp_notification_waits', 'Timed out waiting for browser notification'),
        "5ae03c5c287e167f3c75abeac48d511ba47ddef73ec72c445773ade34053b468"),
    "get_console_logs": (2681, 2689, 12544, 12586, "get_console_logs",
        ('check_mcp_read_allowed', 'logs', 'mcp_vault_quarantine_message'),
        "57c45f70c22e232de1ee72cedbdd1ea4c7f26e61601ab61a9fca9b4a52d01dc3"),
    "get_network_requests": (2691, 2700, 12588, 12650, "get_network_requests",
        ('check_mcp_read_allowed', 'entries->clear()', 'mcp_vault_quarantine_message'),
        "ed4725e79bbaf3c2b55733876e5333aa14a4b416b11c35910e1e8a0395368bfd"),
    "capture_network_response": (2702, 2718, 12719, 12874, "capture_network_response",
        ('check_mcp_read_allowed', 'body_truncated', 'No matching finished'),
        "b634b28eb3314c6f65823dccb787000f95b1493e4b4d6e2f8d76173733648649"),
    "add_network_rule": (2720, 2728, 12962, 13078, "add_network_rule",
        ('request_mcp_approval_on_view', 'rule_count', 'Tab document changed'),
        "1e99d6df2f231b351ff6c0f93fe225bfa8aafe012bc84fc87fd3c0a9fe261673"),
    "list_network_rules": (2730, 2736, 13080, 13103, "list_network_rules",
        ('has_full_mcp_network_rule_access', 'rules', 'requires Full MCP'),
        "241fe792c564732adb8945954f59f92814e58be2c829f6429ac426057bae02fa"),
    "clear_network_rules": (2738, 2745, 13105, 13137, "clear_network_rules",
        ('has_full_mcp_network_rule_access', 'remaining', 'requires Full MCP'),
        "f67e008144c9fcd3d0c2d5fb472dc69c6cbb5f3f16afe4a9b3cea13de25b325a"),
    "eval_js": (2747, 2754, 13139, 13186, "evaluate_javascript",
        ('check_mcp_mutation_allowed', '__lb_eval_ok', 'eval_js is disabled'),
        "fab2cc778055316c1cc1b9deeb99eecec1482af6adc2504412c01814275119ee"),
    "take_screenshot": (2756, 2763, 13188, 13378, "take_screenshot",
        ('validate_mcp_view_visible', 'image_base64_png', 'refusing unredacted capture'),
        "720024c418f9694855229e2a4e7aecaf9ee5ad0c721f9899b7b16e9655f4bf1b"),
    "list_flows": (2765, 2768, 13380, 13389, "list_flows",
        ('flow_store()', 'serialize_flow_summary', 'flows'),
        "26215951a8953f1a34fec9a0b7b4add8dda19e1629b6a2f664a4f36c2659f2dc"),
    "get_flow": (2770, 2776, 13391, 13399, "get_flow",
        ('get_flow(flow_id)', 'serialize_flow_definition', 'Flow not found'),
        "7f7e78f4bdbc18e84118bb9dc54787ae3bc398e6632207dadc7448bcf4fd6276"),
    "save_flow": (2789, 2795, 13401, 13423, "save_flow",
        ('flow_store().get_flow', 'saved', 'Cannot overwrite extension-owned'),
        "a51ae8331da58892b0098c9fd20709bb4fee3d79bce73c9a5070cb50cbdfd47f"),
    "delete_flow": (2797, 2803, 13425, 13440, "delete_flow",
        ('flow_store().get_flow', 'delete_flow(flow_id)', 'Failed to delete flow'),
        "1ed086ab9d293f4149521edeeb0cb613c61bdaaca08e4aee9a1c47369bbd4ec7"),
    "run_flow": (2805, 2819, 13442, 13523, "run_flow",
        ('check_mcp_mutation_allowed', 'start_run', 'Invalid inline flow'),
        "4a24f43b5966b3ec16e699e5b4c36d5c2fa04a6ae200fbc5da9f305d982e45b2"),
    "list_flow_runs": (2821, 2828, 13525, 13544, "list_flow_runs",
        ('check_mcp_read_allowed', 'runs', 'is_view_mcp_secret_tainted'),
        "b47020befa8c049129fbee9590e2f8008a5b726079f45432896c86ba0032fc55"),
    "get_flow_run": (2830, 2836, 13546, 13569, "get_flow_run",
        ('check_mcp_read_allowed', 'get_run(run_id)', 'Flow run not found'),
        "b5d8d88f53988deb29c38ba2166f742a572eaa433974f2e8533a6d161180bee9"),
    "cancel_flow_run": (2838, 2844, 13571, 13581, "cancel_flow_run",
        ('flow_runner()', 'cancel_run', 'Active flow run not found'),
        "98d51fc6dbc306c9690ad6912754f5eed97c53ce1bebe37e7d8cb09b858c37e2"),
    "list_extensions": (2846, 2849, 13583, 13592, "list_extensions",
        ('extension_store()', 'serialize_extension', 'extensions'),
        "fa201c3f1e500b0e5f699861b02f826a644c64d4d1eba66f898e6bedc7215348"),
    "install_unpacked_extension": (2851, 2857, 13594, 13629, "install_unpacked_extension",
        ('request_mcp_user_approval_any_view', 'requires_enable_approval', 'disabled by default'),
        "5bddce8cc989463f2acd92fb19bdcfafebc0fcfffe94ad67ec5df5fe54733ff2"),
    "set_extension_enabled": (2859, 2866, 13631, 13687, "set_extension_enabled",
        ('request_mcp_user_approval_any_view', 'set_enabled', 'Extension changed'),
        "98c013b3c65dbf9e11d01c19ffcfd4c233a4f2eb3bc6350cc3bb4656199d3210"),
    "reload_extension": (2868, 2874, 13689, 13702, "reload_extension",
        ('extension_manager()', 'reloaded', 'Failed reloading'),
        "a0fbfe4f7a59e8ee2fe3c8a71ce20b8331274131762bce94d4f21ad1138e0ab0"),
    "remove_extension": (2876, 2882, 13704, 13715, "remove_extension",
        ('extension_manager()', 'remove_extension(extension_id)', 'Failed removing'),
        "55ab124325e3d56779bb74d9551de3a7ec03b795fc28fbca767ed8ded3e1b678"),
    "inject_extension": (2884, 2896, 13717, 13747, "inject_extension",
        ('check_mcp_mutation_allowed', 'injected_groups', 'Tab not found'),
        "9054d86ac654d3722123c6e2d23c96d56973b85db1779a5505607263021c6d76"),
    "list_page_tools": (2898, 2905, 13790, 13827, "list_page_tools",
        ('check_mcp_read_allowed', 'ensure_webmcp_invocation_token', 'mcp_vault_quarantine_message'),
        "436f797810f526abcab365439851ed9ca174e26eb8b853c55b798a5224bbb948"),
    "call_page_tool": (2907, 2930, 14014, 14360, "call_page_tool",
        ('check_mcp_mutation_allowed', 'call_page_tool_impl', 'WebMCP document changed'),
        "8a8a410890dd6fa5b0bd873ae0f9954a5360db400b5782aa5dea4b31643634e5"),
    "capture_tab_artifact": (3097, 3156, 14769, 15030, "capture_tab_artifact",
        ('call_page_tool_impl', 'store_and_finish', 'requires tool_name'),
        "a0b4aa85f6fe59bcec10108158c990bbc5d449df3e6ab9bacd8ed4000b969eeb"),
    "list_tab_artifacts": (3158, 3168, 15032, 15051, "list_tab_artifacts",
        ('check_mcp_artifact_source_container_allowed', 'artifacts', 'is_mcp_artifact_quarantined'),
        "96b703d7b849f7b157803a84764910c7ec4acab39d092ff0da45bf5fc18e4663"),
    "clear_tab_artifacts": (3170, 3180, 15053, 15079, "clear_tab_artifacts",
        ('m_mcp_paused', 'm_mcp_preview_tokens.clear', 'cleared'),
        "2c7d2d7b7bf9d34ffb025111c3e8709ea2f750a14ce15d309f431d92e6a9063e"),
    "open_artifact_preview": (3266, 3274, 16147, 16281, "open_artifact_preview",
        ('check_mcp_artifact_source_container_allowed', 'preview_url', 'Artifact not found'),
        "a398eaddbb2cadc7a233d1456444bfcb910f3b3299e179b0597efaabb732f700"),
    "list_downloads": (3182, 3209, 15426, 15473, "list_downloads",
        ('check_mcp_download_allowed', 'total_matching', 'must be one of'),
        "c20631ca27da77029e2b52e60e7a8512c9c804e73404c64f5ced948b08f42259"),
    "wait_for_download": (3211, 3249, 15475, 15584, "wait_for_download",
        ('check_mcp_download_allowed', 'download_status_is_terminal', 'Timed out waiting for download'),
        "da53ad96f6c9d027d9f9a4f885f3859dc708aed745046739a815653516b84016"),
    "capture_download_artifact": (3251, 3264, 15586, 15732, "capture_download_artifact",
        ('check_mcp_download_allowed', 'artifact_count', 'exceeds 8 MiB'),
        "007c2b1e8c4dc60e67e83416766e9ce0f5c912bc68dd0762ed9483f6c44af20d"),
    "manage_download": (3276, 3285, 15734, 15794, "manage_download",
        ('check_mcp_download_allowed', 'pause_download', 'does not support pause'),
        "0b318d0494eec2d2ab3957dabf10b6273a74ef4ec07deecf0b19329c20a74d56"),
    "inspect_site_manifests": (2932, 2940, 13829, 14012, "inspect_site_manifests",
        ('check_mcp_read_allowed', 'auto_trust_allowed', 'Unexpected manifest'),
        "a94fa8ebe98544d7ffe8db5defd6ea07393ccb68640037a76a86ecc0f1021000"),
    "list_skills": (2942, 2959, 16587, 16632, "list_skills_tool",
        ('check_mcp_read_allowed', 'matching_skills_for_url', 'Invalid URL filter'),
        "8c2c13013bea379843ebd38104ba2d612f447e4ef196bc8ee8f6d9db766c5071"),
    "read_skill": (2961, 2987, 16634, 16702, "read_skill_tool",
        ('is_safe_skill_relative_path', 'digest', 'Skill not found or disabled'),
        "84e1f4b087f5272052e8eb91e3d8dba168c24569fb4f440bfcfbc54a3bcc834b"),
    "save_skill": (2989, 2995, 16704, 16728, "save_skill_tool",
        ('mcp_allow_skill_write', 'saved', 'Invalid skill definition'),
        "96c56f098a29e7eaddabba6265ac1d60b98425eda410b93b70c6bd037dbe9d90"),
    "delete_skill": (2997, 3003, 16730, 16746, "delete_skill_tool",
        ('mcp_allow_skill_write', 'deleted', 'Failed deleting skill'),
        "1fcf662c79875be8681818d7b5528414ff9316a8ce44aa464d63f7f3324cfa94"),
    "list_credentials": (3005, 3014, 16748, 16783, "list_credentials_tool",
        ('is_unlocked', 'serialize_vault_credential_metadata', 'Credential vault is locked'),
        "80e095b948dfa92cedc253f10f773b10d1a226438f2be5335841a08558de9650"),
    "fill_credential": (3016, 3043, 16880, 17000, "fill_credential_tool",
        ('request_mcp_user_approval', 'mark_view_mcp_secret_tainted', 'origin or container changed'),
        "698430f97d2f2b3f0458d7b147f278fbdfae494af77a697cec2513353fbb718b"),
    "login_with_credential": (3045, 3095, 17002, 17261, "login_with_credential_tool",
        ('request_mcp_user_approval', 'submitted: true', 'Navigation timeout'),
        "007ffc220a5076023ef20f4ccc856da3c85b486edb543f2461374338099f466d"),
    "get_guest_screen": (2203, 2211, 9935, 10057, "control_unkernel_desktop",
        ('validate_mcp_view_visible', 'untrusted_visual_content', 'get_guest_screen takes no arguments'),
        "c2ac47ab868683c6319a5fe65f8fce3ecfcd11d422ff4b69ee1c70b38e8aab5c"),
    "click_guest_screen": (2203, 2211, 9935, 10057, "control_unkernel_desktop",
        ('validate_mcp_view_visible', 'pointerMove', 'Click coordinates must'),
        "161fcfe9a837a24d195b46ce4bb14db5f17fc1e555d10a8bf5f409acb730ab39"),
    "type_guest_text": (2203, 2211, 9935, 10057, "control_unkernel_desktop",
        ('validate_mcp_view_visible', 'delivered', 'Provide 1 to 256'),
        "25b588c038165c040240640ba16b15c79e46502294fb4ecf781206811b39f978"),
    "press_guest_key": (2203, 2211, 9935, 10057, "control_unkernel_desktop",
        ('validate_mcp_view_visible', 'delivered', 'Choose a single editing'),
        "2a6ec5b6284a1e5cf15b2bdabb5477ea2045fe62c8a81fbaca290578892518e5"),
}
NESTED_SHA256 = "a6f0adfc09c422304bbd1d89759ffe0408a7298355b9b97f192a850e09ad51e3"


def digest(value):
    return hashlib.sha256(value.encode("utf8")).hexdigest()


def export_schemas(path):
    """Consume the three independent outputs from build_tool_definitions."""
    general, web, desktop = (json.loads(l) for l in path.read_text(encoding="utf8").splitlines() if l.strip())
    if [len(general), len(web), len(desktop)] != [71, 4, 8]:
        raise ValueError("Unexpected tool count")
    if web != [v for v in general if v["name"] in WEB] or desktop[:4] != web:
        raise ValueError("Filtered schema changed")
    if {v["name"] for v in desktop[4:]} != GUEST:
        raise ValueError("Guest schema changed")
    return {v["name"]: v["inputSchema"] for v in general + desktop[4:]}


def describe(schema):
    types = {"string": "texto", "integer": "entero", "number": "número", "boolean": "bool",
             "array": "lista", "object": "objeto"}
    value = schema["type"]
    kind = " o ".join(types[k] for k in value) if isinstance(value, list) else types[value]
    if "items" in schema:
        kind += "(" + describe(schema["items"]) + ")"
    if "minItems" in schema:
        kind += f" con al menos {schema['minItems']} elemento"
    if isinstance(schema.get("additionalProperties"), dict):
        kind += " con valores de tipo " + describe(schema["additionalProperties"])
    if "enum" in schema:
        kind += "{" + ", ".join(schema["enum"]) + "}"
    for lo, hi in [("minimum", "maximum"), ("minLength", "maxLength")]:
        if lo in schema or hi in schema:
            kind += f"({schema.get(lo, '…')}..{schema.get(hi, '…')})"
    if "default" in schema:
        kind += "=" + json.dumps(schema["default"], ensure_ascii=False)
    return kind


def signature(schema):
    required = schema.get("required", [])
    return ", ".join(f"`{name}{'' if name in required else '?'} {describe(prop)}`"
                     for name, prop in schema["properties"].items()) or "Sin parámetros."


def nested(schemas):
    def visit(path, obj):
        if "items" in obj:
            yield from visit(path + "[]", obj["items"])
        if "properties" in obj:
            yield f"- `{path}` admite {signature(obj)}."
            for name, prop in obj["properties"].items():
                yield from visit(path + "." + name, prop)

    flow = schemas["save_flow"]["properties"]["flow"]
    inline = schemas["run_flow"]["properties"]["flow"]
    if flow | {"description": inline["description"]} != inline:
        raise ValueError("The saved and inline flow schemas differ")
    return "\n".join([*visit("flow", flow), *visit("skill", schemas["save_skill"]["properties"]["skill"])])


def verify_export(path, document):
    schemas = export_schemas(path)
    if list(schemas) != list(EXPECTED):
        raise ValueError("Repeated, missing or reordered declarations")
    for name, schema in schemas.items():
        if schema.get("additionalProperties") is not False or schema["type"] != "object":
            raise ValueError(name)
        section = document.split("### `" + name + "`\n\n", 1)[1].split("\n\n", 1)[0]
        if section.splitlines()[0] != "- **Entradas** " + signature(schema):
            raise ValueError(f"Inputs differ for {name}")
    if nested(schemas) not in document:
        raise ValueError("Nested input mismatch")


def dispatch_fallbacks(handler):
    """Read the scalar argument fallbacks and the typed defaults in the dispatcher."""
    matches = re.findall(
        r'arguments\.get_\w+(?:<\w+>)?\("(\w+)"sv\)\.value_or\(("[^"]*"(?:_string|sv)?|true|false|\d+)\)',
        handler,
    )
    for field in ("kind", "max_chars", "limit", "timeout_ms"):
        literal = re.search(rf'\b(?:String|size_t|u32) {field} = ("[^"]*"_string|\d+);', handler)
        if literal:
            matches.append((field, literal[1]))
    return [f"{name}={value.removesuffix('_string').removesuffix('sv')}" for name, value in matches]


def fallback_line(values):
    return "- **Al omitir argumentos** " + ", ".join(f"`{v}`" for v in values) + "."


def declared_inputs(cpp):
    """Read top-level names and required lists directly from each builder call."""
    previous = cpp.index("static void append_unkernel_control_tools(")
    end = cpp.index("if (!webmcp_only)", previous)
    found = {}
    for m in re.compile(r'make_tool_schema\(\s*"(\w+)"sv').finditer(cpp, previous, end):
        keys = re.findall(r'(?m)^\s*(?:props|click|typing|keyboard)\.set\("(\w+)"sv', cpp[previous:m.start()])
        call = cpp[m.start():cpp.index("));", m.start())]
        required = re.findall(r'"(\w+)"sv', call.partition("Array {")[2])
        if m[1] in found or len(keys) != len(set(keys)):
            raise ValueError(f"Duplicate definition or property {m[1]}")
        found[m[1]] = (keys, required)
        previous = m.start()
    return found


class Operations(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.doc = DOCUMENT.read_text(encoding="utf8")
        cls.cpp = read_git(ROOT, "show", NATIVE + ":" + MCP).decode()
        cls.app = read_git(ROOT, "show", NATIVE + ":" + APP).decode()
        cls.schema = declared_inputs(cls.cpp)
        cls.parts = {m[1]: m[2] for m in re.finditer(
            r"(?m)^### `(\w+)`\n\n((?:- [^\n]+\n){5,6})", cls.doc)}

    def test_every_schema_and_required_parameter(self):
        self.assertEqual(len(EXPECTED), 75)
        self.assertEqual(set(self.schema), set(EXPECTED))
        self.assertEqual(list(self.parts), list(EXPECTED))
        self.assertEqual(re.findall(r"(?m)^### (.*)$", self.doc), [f"`{n}`" for n in EXPECTED])
        self.assertEqual(len(set(self.schema) - GUEST), 71)
        self.assertEqual(sum(bool(r) for _, r in self.schema.values()), 56)
        for name, (keys, required) in self.schema.items():
            with self.subTest(name=name):
                line = self.parts[name].splitlines()[0]
                parsed = re.findall(r"`(\w+)(\??) [^`]+`", line)
                self.assertEqual([key for key, _ in parsed], keys)
                self.assertEqual([key for key, mark in parsed if not mark], required)

    def test_permissions_effects_and_limits(self):
        server, app = self.cpp.splitlines(), self.app.splitlines()
        for name, (first, last, start, stop, method, evidence, fingerprint) in EXPECTED.items():
            with self.subTest(name=name):
                handler = "\n".join(server[first - 1:last])
                if name in GUEST:
                    self.assertIn("is_unkernel_control_tool(tool_name)", handler)
                else:
                    self.assertTrue(handler.strip().startswith(f'if (tool_name == "{name}"sv) {{'))
                self.assertIn(f"delegate.{method}(", handler)
                impl = "\n".join(app[start - 1:stop])
                self.assertIn(f"Application::{method}(", impl)
                self.assertTrue(impl.endswith("}"))
                for literal in evidence:
                    self.assertIn(literal, handler + "\n" + impl, name)
                section = self.parts[name]
                self.assertIn(f"({URL}{MCP}#L{first}-L{last})", section)
                self.assertIn(f"({URL}{APP}#L{start}-L{stop})", section)
                # Covers type, default, range, enum and reviewed prose per entry.
                self.assertEqual(digest(section), fingerprint, f"Review scope, result and failures of {name}")

    def test_nested_declarations_and_documented_exceptions(self):
        nested_block = self.doc.split("## Entradas anidadas\n\n", 1)[1].split("\n\n")[1]
        self.assertEqual(digest(nested_block), NESTED_SHA256)
        self.assertIn("`id texto`", nested_block)
        self.assertIn("`steps lista(objeto) con al menos 1 elemento`", nested_block)
        self.assertIn("`variables? objeto con valores de tipo texto`", nested_block)
        self.assertIn('steps_schema.set("minItems"sv, 1)', self.cpp)
        self.assertIn('var_value_schema.set("type"sv, "string"sv)', self.cpp)
        self.assertIn('variables_schema.set("additionalProperties"sv, move(var_value_schema))', self.cpp)
        self.assertIn("`flow.steps[].locator`", nested_block)
        self.assertIn('result.set("isError"sv, call_result.is_error)', self.cpp)
        self.assertIn("m_mcp_notifications.remove_all_matching(matches)", self.app)
        self.assertIn("artifact_id.has_value() && !artifact_id->is_empty()", self.app)
        self.assertIn("Sin ID o con cadena vacía borra todos", self.parts["clear_tab_artifacts"])
        self.assertIn("m_mcp_tab_artifacts.clear()", self.app)
        self.assertIn("text->bytes().size() > 256", self.app)
        self.assertIn("256 bytes UTF-8", self.parts["type_guest_text"])
        self.assertIn("bool should_quarantine = (field == \"password\"sv || field == \"totp\"sv)", self.app)
        self.assertIn("Contraseña y TOTP requieren aprobación", self.parts["fill_credential"])
        self.assertIn("history_traversal_target(delta)", self.app)
        self.assertIn("traverse_the_history_to_step(expected_target.step)", self.app)

    def test_schemas_with_multiple_visibility_modes(self):
        self.assertEqual(set(EXPECTED) & WEB, WEB)
        self.assertEqual(set(EXPECTED) & GUEST, GUEST)
        self.assertEqual(len(set(EXPECTED) - GUEST - WEB), 67)
        self.assertIn("if (!webmcp_only)", self.cpp)
        self.assertLess(self.cpp.index("if (!webmcp_only)"), self.cpp.index("append_unkernel_control_tools(filtered)"))
        self.assertIn("is_webmcp_only_allowed_tool(tool_name)", self.cpp)
        self.assertIn("unkernel_desktop_control_enabled() && is_unkernel_control_tool(tool_name)", self.cpp)

    def test_dispatch_fallbacks_and_completion(self):
        server = self.cpp.splitlines()
        count = 0
        for name, (a, b, *_rest) in EXPECTED.items():
            with self.subTest(name=name):
                values = dispatch_fallbacks("\n".join(server[a - 1:b]))
                lines = [l for l in self.parts[name].splitlines() if l.startswith("- **Al omitir argumentos**")]
                self.assertEqual(lines, [fallback_line(values)] if values else [])
                count += len(values)
        self.assertEqual(count, 59)
        flow = self.parts["run_flow"]
        for value in ("open_new_tab=true", "wait=true", "close_tab_on_finish=false",
                      "started=true", "run_id", "status=running", "tab_id", "passed", "isError=true"):
            self.assertIn("`" + value + "`", flow)
        _, _, first, last, *_ = EXPECTED["run_flow"]
        impl = "\n".join(self.app.splitlines()[first - 1:last])
        before, after = impl.split("if (!wait) {")
        accepted, finished = after.split("auto shared =")
        self.assertIn('Invalid inline flow', before)
        for code in ('result.set("started"sv, true)', 'result.set("run_id"sv, started.value())',
                     'result.set("status"sv, "running"sv)', 'result.set("tab_id"sv, *run->tab_id)'):
            self.assertIn(code, accepted)
        for branch in (accepted, finished):
            self.assertIn("started.is_error()", branch)
            self.assertIn("Could not start flow run", branch)
        rule = re.findall(r'result\.is_error = record\.status (!=|==) "(\w+)"sv;', finished)
        self.assertEqual(rule, [("!=", "passed")])
        for status, expected_error in (("passed", False), ("failed", True), ("cancelled", True)):
            self.assertEqual(status != rule[0][1], expected_error)
        self.assertIn('stored.set("status_code"sv, static_cast<u64>(200))', self.app)

    def test_quarantine_blocks_reads(self):
        methods = ("get_accessibility_tree get_dom_tree get_page_source find_elements get_page_snapshot "
                   "get_page_markdown wait_for get_console_logs get_network_requests capture_network_response "
                   "list_page_tools inspect_site_manifests").split()
        for name in methods:
            with self.subTest(name=name):
                _, _, first, last, *_ = EXPECTED[name]
                block = "\n".join(self.app.splitlines()[first - 1:last])
                self.assertRegex(block, r"if \(is_view_mcp_secret_tainted\(tab_id\)\) \{\s*"
                                        r"on_complete\(mcp_error_result\(mcp_vault_quarantine_message\)\);\s*return;")
                self.assertIn("La cuarentena de secretos bloquea la operación.", self.parts[name])
        self.assertIn("until navigation commits to a new document.", self.app)
        self.assertIn("hasta confirmar la navegación a un documento nuevo", self.doc)

    def test_deferred_waits_and_preview_limits(self):
        for name, timeout in (("wait_for", "condition"), ("wait_for_download", "download"),
                              ("wait_for_notification", "browser notification")):
            with self.subTest(name=name):
                _, _, first, last, *_ = EXPECTED[name]
                block = "\n".join(self.app.splitlines()[first - 1:last])
                self.assertIn("clamp(timeout_ms, 100u, 60000u)", block)
                self.assertIn("100–60 000 ms", self.parts[name])
                self.assertIn("Timed out waiting for " + timeout, block)
                self.assertIn("Timed out waiting for " + timeout, self.parts[name])
                if name == "wait_for":
                    self.assertLess(block.index("if (satisfied)"), block.index("MonotonicTime::now() >="))
                    self.assertIn("from_milliseconds(150)", block)
                    self.assertIn("mcp_error_result(reason.value_or(", block)
        preview = self.doc.split("\n## Tipos de vista previa\n", 1)[1].split("\n## ", 1)[0]
        supported = self.app.split("static bool preview_base_mime_is_supported(", 1)[1].split("\n}", 1)[0]
        types = re.findall(r'equals_ignoring_ascii_case\("([^"]+)"sv\)', supported)
        self.assertEqual(len(types), 10)
        self.assertEqual(re.findall(r"`([a-z]+/[\w+.-]+)`", preview), types)
        _, _, first, last, *_ = EXPECTED["open_artifact_preview"]
        branch = "\n".join(self.app.splitlines()[first - 1:last])
        for token in ("webmcp-only mode", "policy.max_tabs", "is_mcp_artifact_quarantined(*found)",
                      "check_mcp_artifact_source_container_allowed(*found)", "!preview_base_mime_is_supported(base_mime)",
                      "resolved_container.is_error()", "m_mcp_preview_tokens.size() >= 64",
                      "m_mcp_preview_tokens.remove(*oldest_key)", "set_mcp_access_mode(MCPAccessMode::ReadOnly)"):
            self.assertIn(token, branch)
        for term in ("cuarentena", "modo exclusivo WebMCP", "tipos MIME", "64 accesos", "solo lectura"):
            self.assertIn(term, self.parts["open_artifact_preview"])

    def test_application_limits_and_fallback_values(self):
        def implementation(name):
            _, _, first, last, *_ = EXPECTED[name]
            return "\n".join(self.app.splitlines()[first - 1:last])

        for name, field in (("create_container", "color"), ("migrate_tab_container", "target_color")):
            with self.subTest(operation=name):
                self.assertIn(field + '.value_or("#3b82f6"_string)', implementation(name))
                self.assertIn(f'`{field}="#3b82f6"`', self.parts[name])
        self.assertIn("target_name.value_or(target_id)", implementation("migrate_tab_container"))
        rules = implementation("add_network_rule")
        self.assertIn('existing.get_u64("tab_id"sv) == tab_id && existing.get_string("id"sv) == rule_id', rules)
        self.assertRegex(rules, r"if \(m_mcp_network_intercept_rules.size\(\) >= 128 && !replaces_existing_rule\) \{\s*"
                                r'on_complete\(mcp_error_result\("Maximum of 128 active network intercept rules reached"sv\)\);\s*return;')
        self.assertIn("clamp(*status_code, static_cast<u64>(100), static_cast<u64>(599))", rules)
        self.assertIn("body->bytes().size() > 2 * 1024 * 1024", rules)
        for term in ("128 reglas activas", "mismo `tab_id` e `id`", "100 a 599", "2 MiB"):
            self.assertIn(term, self.parts["add_network_rule"])
        manifests = implementation("inspect_site_manifests")
        self.assertIn('clamp(arguments.get_u64("max_bytes_per_manifest"sv).value_or(16384), 1024ULL, 65536ULL)', self.cpp)
        self.assertIn("clamp(max_bytes_per_manifest, static_cast<size_t>(1024), static_cast<size_t>(65536))", manifests)
        self.assertIn("Math.max(1024, Math.min(65536, Number(cfg.max_bytes || 16384)))", manifests)
        self.assertIn("1 024–65 536 bytes", self.parts["inspect_site_manifests"])
        first, last, *_ = EXPECTED["wait_for_download"]
        dispatch = "\n".join(self.cpp.splitlines()[first - 1:last])
        self.assertIn("!parsed_timeout.has_value() || *parsed_timeout < 100 || *parsed_timeout > 60000", dispatch)
        self.assertIn("El despacho rechaza `timeout_ms` fuera", self.parts["wait_for_download"])
        for term in ("!e.response_body_source_allowed", "!e.response_body_is_final_exposed",
                     "e.top_level_document_id != active_top_level_document_id_for_mcp_view(tab_id)",
                     "!mcp_network_response_may_be_captured(e.source_origin, view->url())"):
            self.assertIn(term, implementation("capture_network_response"))

    def test_tab_capacity_and_buffer_scope(self):
        def impl(name):
            _, _, first, last, *_ = EXPECTED[name]
            return "\n".join(self.app.splitlines()[first - 1:last])

        self.assertIn("if (!close_source_tab && list_allowed_tabs().size() >= policy.max_tabs)",
                      impl("migrate_tab_container"))
        self.assertIn("solo cuando conserva la de origen (`close_source_tab=false`)", self.parts["migrate_tab_container"])
        logs = impl("get_console_logs")
        self.assertLess(logs.index("entries->size() - clamped_limit"), logs.index("entries->clear()"))
        self.assertRegex(logs, r"if \(clear\)\s+entries->clear\(\);")
        self.assertIn("vacía todo el registro de la pestaña", self.parts["get_console_logs"])
        notices = impl("list_notifications")
        before, matches = notices.split("auto matches =", 1)
        self.assertIn("check_mcp_read_allowed(*tab_id,", before)
        self.assertIn("is_view_mcp_secret_tainted(*tab_id)", before)
        for check in ("!entry.tab_id.has_value()", "check_mcp_read_allowed(*entry.tab_id,",
                      "is_view_mcp_secret_tainted(*entry.tab_id)", "!is_mcp_notification_origin_allowed(entry.origin, policy)"):
            self.assertLess(matches.index(check), matches.index("return false;"))
        self.assertIn("m_mcp_notifications.remove_all_matching(matches)", matches)
        self.assertIn("Con o sin ese filtro, cada entrada", self.parts["list_notifications"])
        event = self.app.split("void Application::handle_browser_notification_event(", 1)[1].split("\n}", 1)[0]
        for witness in ("allowed_context = entry.tab_id.has_value()", "m_mcp_notification_waits",
                        "matched_wait_ids.append(wait_id)", "finish_mcp_notification_wait(wait_id,"):
            self.assertIn(witness, event)
        self.assertEqual(event.count("CaseSensitivity::CaseInsensitive"), 2)
        self.assertNotIn("m_mcp_notifications", impl("wait_for_notification"))
        self.assertIn("No busca en el historial", self.parts["wait_for_notification"])

    def test_object_input_compatibility_and_flow_selection(self):
        def dispatch(name):
            first, last, *_ = EXPECTED[name]
            return "\n".join(self.cpp.splitlines()[first - 1:last])

        extract = self.cpp.split("auto extract_flow_value =", 1)[1].split("return {};", 1)[0]
        for token in ('args.get_object("flow"sv)', 'args.get_string("flow"sv)', 'JsonValue::from_string(*flow_str)',
                      '!parsed.is_error() && parsed.value().is_object()'):
            self.assertIn(token, extract)
        for name in ("save_flow", "run_flow"):
            self.assertIn("extract_flow_value(arguments)", dispatch(name))
            self.assertIn("`flow` como objeto o texto JSON de objeto", self.parts[name])
        self.assertIn("Missing object parameter 'flow'", dispatch("save_flow"))
        self.assertIn("move(inline_flow)", dispatch("run_flow"))
        runner = read_git(ROOT, "show", NATIVE + ":Libraries/LibWebView/Automation/FlowRunner.cpp").decode()
        self.assertIn("if (request.inline_flow.has_value())", runner)
        self.assertIn("} else if (request.flow_id.has_value())", runner)
        self.assertIn("Either 'flow_id' or inline 'flow' must be provided", runner)
        self.assertIn("val.is_number() || val.is_bool()", self.app)
        self.assertIn("request.variables.set(key, val.serialized())", self.app)
        self.assertIn("omite valores nulos, objetos y listas", self.doc)
        for name in ("call_page_tool", "capture_tab_artifact"):
            with self.subTest(name=name):
                handler = dispatch(name)
                for token in ('JsonObject tool_args;', 'arguments.get_object("arguments"sv)',
                              'arguments.get_string("arguments"sv)', "JsonValue::from_string(*arg_str)",
                              'parsed.is_error() || !parsed.value().is_object()', 'tool_args = parsed.release_value().as_object()',
                              'arguments.has("arguments"sv) && !arguments.get("arguments"sv)->is_null()'):
                    self.assertIn(token, handler)
                self.assertEqual(handler.count("Parameter 'arguments' must be"), 2)
                self.assertIn("`arguments` como objeto o texto JSON de objeto", self.parts[name])
                self.assertIn("Omitido o nulo equivale a `{}`", self.parts[name])

    def test_secret_mark_precedes_field_or_form_error(self):
        for name, marks, failure in (
            ("fill_credential", ["resolved.value()"], "Refusing to inject password into non-password input"),
            ("login_with_credential", ["*password_val", "*totp_val"], "No matching login inputs found on page")
        ):
            with self.subTest(name=name):
                _, _, first, last, *_ = EXPECTED[name]
                handler = "\n".join(self.app.splitlines()[first - 1:last])
                for secret in marks:
                    mark = handler.index(f"mark_view_mcp_secret_tainted(tab_id, {secret})")
                    self.assertLess(handler.index("resolve_field_value("), mark)
                    self.assertLess(mark, handler.index(failure))
                    self.assertLess(mark, handler.index("execute_mcp_js_json("))
                self.assertNotIn("clear_view_mcp_secret_taint(", handler)
                self.assertIn("Un error posterior no revierte la cuarentena", self.parts[name])
        taint = self.app.split("void Application::mark_view_mcp_secret_tainted(", 1)[1].split("\n}", 1)[0]
        for effect in ("m_mcp_secret_tainted_views.set(view_id)", "m_mcp_snapshot_baselines.remove(view_id)",
                       "entry.response_body.clear()", "art.tainted = true", "art.granted_to_app_mode = false",
                       "m_mcp_notifications.remove_all_matching"):
            self.assertIn(effect, taint)

    def test_last_snapshot_is_per_tab_not_per_selector(self):
        name = "get_page_snapshot"
        _, _, first, last, *_ = EXPECTED[name]
        impl = "\n".join(self.app.splitlines()[first - 1:last])
        header = read_git(ROOT, "show", NATIVE + ":Libraries/LibWebView/Application.h").decode()
        self.assertIn("HashMap<u64, MCPSnapshotBaseline> m_mcp_snapshot_baselines;", header)
        self.assertIn("m_mcp_snapshot_baselines.get(tab_id)", impl)
        self.assertIn("if (diff && prev.has_value() && prev->url == cur_url && prev->root_selector == root_key)", impl)
        self.assertRegex(impl, r'} else if \(diff\) \{\s*obj.set\("diff_mode"sv, false\);\s*'
                               r'obj.set\("diff_baseline_reset"sv, true\);\s*}\s*'
                               r'm_mcp_snapshot_baselines.set\(tab_id, MCPSnapshotBaseline \{')
        self.assertIn(".root_selector = move(root_key)", impl)
        self.assertIn(".url = move(cur_url)", impl)
        self.assertLess(impl.index("++removed_count;"), impl.index("if (removed.size() < 50)"))
        self.assertIn("document.createTreeWalker(document.body", impl)
        self.assertIn("slice(0, 2000)", impl)
        self.assertIn("AK::abs(cv - pv) > 4", self.app)
        for claim in ("una sola base por pestaña", "incluso con `diff=false`", "URL y `root_selector`",
                      "`diff_baseline_reset=true`", "A → B → A reinicia dos veces"):
            self.assertIn(claim, self.parts[name])
        self.assertIn("`removed_elements` describe hasta 50", self.doc)

    def test_input_routes_and_egress(self):
        guarded = set()
        for name, (_, _, first, last, *_) in EXPECTED.items():
            impl = "\n".join(self.app.splitlines()[first - 1:last])
            if "run_mcp_egress_gated_mutation(*this," in impl:
                self.assertIn("control de salida al origen", self.parts[name])
                guarded.add(name)
        self.assertEqual(guarded, {"click", "type_text", "press_key", "drag", "select_option", "eval_js"})
        gate = self.app.split("static void run_mcp_egress_gated_mutation(", 1)[1].split("\n}", 1)[0]
        self.assertEqual(gate.count("check_mcp_mutation_allowed("), 2)
        self.assertLess(gate.index("request_mcp_user_approval("), gate.index("serialize() != expected_origin"))
        _, _, first, last, *_ = EXPECTED["type_text"]
        impl = "\n".join(self.app.splitlines()[first - 1:last])
        steps = ("if (!has_ref && !has_selector && !has_element_id)", "perform_mcp_keyboard_text(",
                 "if (use_keyboard && (has_ref || has_selector))", "resolve_mcp_target_center(",
                 "perform_mcp_keyboard_text(", "if (has_ref)", "el.textContent = prev",
                 "new Event('input'", "new Event('change'", '"element_send_keys"_string',
                 '"element_clear"_string', "if (element_id.has_value()", '"find_element"_string')
        cursor = 0
        for step in steps:
            cursor = impl.index(step, cursor) + len(step)
        for term in ("Sin destino", "`use_keyboard=true`", "modifica el DOM", "`element_send_keys`"):
            self.assertIn(term, self.parts["type_text"])

    def test_eval_completion_and_timeout(self):
        _, _, first, last, *_ = EXPECTED["eval_js"]
        impl = "\n".join(self.app.splitlines()[first - 1:last])
        self.assertEqual(impl.count("is_view_mcp_secret_tainted(tab_id)"), 2)
        self.assertIn("build_async_eval_payload(move(script), 10000)", impl)
        self.assertIn('obj.get_string("__lb_eval_err"sv)', impl)
        self.assertIn("scrub_mcp_tool_result(mcp_error_result(*err))", impl)
        wrapper = self.app.split("static JsonObject build_async_eval_payload(", 1)[1].split("\n}\n", 1)[0]
        for token in ("if (__lb_settled) return;", "__lb_settled = true;", "clearTimeout(__lb_timer)",
                      "setTimeout(() =>", "Script execution timed out after ' + __lb_timeout_ms + 'ms'",
                      "val === undefined ? null : val"):
            self.assertIn(token, wrapper)
        self.assertIn("Script execution timed out after 10000ms", self.parts["eval_js"])
        self.assertIn("Solo acepta la primera resolución", self.doc)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Compare the native schema export with the documented signatures.")
    parser.add_argument("--export", type=Path, required=True)
    verify_export(parser.parse_args().export, DOCUMENT.read_text(encoding="utf8"))
    print("Validated 71 general, 4 WebMCP and 8 WebMCP with desktop controls.")

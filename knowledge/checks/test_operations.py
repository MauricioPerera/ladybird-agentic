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
        "9821e23051214458e10d0b4e5ef6002453617405b82caef667d0b9c7205cdb4f"),
    "create_container": (2278, 2290, 7897, 7938, "create_container_tool",
        ('mcp_container_policy_mode', 'created', 'Container store is unavailable'),
        "9649ffec03e6835a624379e077fc6629b843fcfc4f088062e635b8bd0cf44b9c"),
    "open_tab": (2292, 2303, 7940, 8072, "open_tab",
        ('validate_mcp_url', 'tab_id', 'Maximum concurrent MCP tabs'),
        "b541f04535d9a80c658b414a7c440d1a3dc96dac098a63ed9599c96c49c91f0b"),
    "migrate_tab_container": (2305, 2322, 8114, 8338, "migrate_tab_container",
        ('check_mcp_mutation_allowed', 'source_tab_closed', 'Source tab URL'),
        "18c70890d7691d7b627d83021d60bb6906b45fb39fd908d8b9b440383eb2c2a1"),
    "switch_tab": (2324, 2330, 8074, 8092, "switch_tab",
        ('find_allowed_mcp_view', 'switched', 'mcp_denied_message'),
        "5f35693fd641c9ac4e9e4759c0fbc0443b9f511f4b86a97f9641662a4dbf174a"),
    "close_tab": (2332, 2338, 8094, 8112, "close_tab",
        ('check_mcp_mutation_allowed', 'force_close', 'mcp_denied_message'),
        "bb8cdf56c67e9395cfebb645679d444acc63526a599bc7ba21c88ef2052949b4"),
    "navigate": (2340, 2348, 8340, 8402, "navigate_tab",
        ('authorize_mcp_navigation', 'same_document', 'validate_mcp_url'),
        "79911e4455155ca8b577db12e7677f7e063563ae2ba91af33b0fef71f3ca0e5c"),
    "reload": (2350, 2357, 8404, 8427, "reload_tab",
        ('check_mcp_mutation_allowed', 'reloading', 'mcp_denied_message'),
        "7de20521b433c19366c0f78e76eeb3642d7a08c8bf92e3f2af2005b698eeb6d5"),
    "go_back": (2359, 2365, 8429, 8441, "go_back",
        ('traverse_mcp_history', '-1, "navigate back"', 'mcp_error_result'),
        "2cb0b89a71a00a5d3b704ccbc98fef545e5d284e39c77cf387fdb7ac28a989d5"),
    "go_forward": (2367, 2373, 8443, 8455, "go_forward",
        ('traverse_mcp_history', '1, "navigate forward"', 'mcp_error_result'),
        "aba82a2032484bfe45755e22614b43a27c9e252dac45bb4093a26b893ba11822"),
    "get_accessibility_tree": (2375, 2381, 8459, 8495, "get_accessibility_tree",
        ('check_mcp_read_allowed', 'finish_mcp_tree_wait', 'Timed out waiting for accessibility tree'),
        "bb7dea0ba8690ca83666f24e0333a5ff1d0d44eb73b7f914402b82c799e0a8b5"),
    "get_dom_tree": (2383, 2389, 8497, 8535, "get_dom_tree",
        ('check_mcp_read_allowed', 'scrub_mcp_tool_result', 'Timed out waiting for DOM tree'),
        "52f490962d02907d3faf8a416db3a0c1557ca35e1a32c76157a8decf3e6968c0"),
    "get_page_source": (2391, 2397, 8537, 8571, "get_page_source",
        ('check_mcp_read_allowed', 'framed_source', 'mcp_vault_quarantine_message'),
        "98621193ea1bc6f086f570eb90ed7155c0ed0a88087364cf91e4d3c0bb0040f5"),
    "find_elements": (2399, 2407, 8573, 8611, "find_elements",
        ('check_mcp_read_allowed', 'elements', 'Missing required parameters'),
        "ee448d9cccec269a42e59173e69b0a7f902b4398b4f18ab4055619a206e01540"),
    "click": (2420, 2443, 10174, 10368, "click_element",
        ('check_mcp_mutation_allowed', 'clicked', "click 'button' must"),
        "0a2b0a65fab3e4991bbd4b121205c93293337070abdf3e48185bae9da61b6a7a"),
    "type_text": (2445, 2458, 10370, 10506, "type_text",
        ('check_mcp_mutation_allowed', 'perform_mcp_keyboard_text', 'Matched element response missing'),
        "68c3eebad24134f19e970dd34f970fa712672a79aec86494c8b7547042d78787"),
    "get_page_snapshot": (2460, 2470, 10547, 10909, "get_page_snapshot",
        ('check_mcp_read_allowed', 'diff_baseline_reset', 'mcp_vault_quarantine_message'),
        "c939e992d5bf4b93990786b8e0b0a4e53bf4070c75047e43c73ad2278c45cc29"),
    "get_page_markdown": (2472, 2483, 11137, 11180, "get_page_markdown",
        ('check_mcp_read_allowed', 'mcp_page_markdown_js', 'mcp_vault_quarantine_message'),
        "d9b3850d00bc77e4b3edf5b171ebe1939cf0fcf9883d7b26d704f1134b5ab633"),
    "press_key": (2485, 2493, 11182, 11251, "press_key",
        ('check_mcp_mutation_allowed', 'pressed', 'Missing required parameters'),
        "844f0740218b3a74f0d4436bbd8dfde05135b12d64100cabae747381303f4da8"),
    "scroll": (2495, 2503, 11253, 11308, "scroll_page",
        ('check_mcp_mutation_allowed', 'scrolled', 'res.error'),
        "0ddfef0159dba3e6894f9cd30a2ec768e4bafe83a30ef5eed07a23404ddd9df5"),
    "wheel": (2505, 2521, 11310, 11376, "wheel",
        ('validate_mcp_view_visible', 'wheeled', 'wheel requires non-zero'),
        "d50cec1cdd61b5834d84ac7eefdccdbfe080d4d143857cd04360584dadd24079"),
    "hover": (2523, 2538, 11378, 11450, "hover_element",
        ('check_mcp_mutation_allowed', 'hovered', 'hover requires'),
        "af607efc851330caec43403032eb28bd91fe7ebfc63ee11801b6d97f6d00e46a"),
    "drag": (2540, 2571, 11452, 11643, "drag",
        ('validate_mcp_view_visible', 'dragged', 'drag requires source'),
        "7f8652fc08ee7c405c09a520c66b00d19e4782664139a37aac9ae17aaa2fec97"),
    "upload_file": (2573, 2600, 11832, 12038, "upload_file",
        ('request_mcp_user_approval', 'file_count', 'upload_file requires'),
        "c23dd8e3f9a77091b3b62538591d357fa14e48791540499783600584c3578c1a"),
    "list_upload_files": (2602, 2605, 12040, 12089, "list_upload_files",
        ('is_directory', 'upload_directory', 'is_link'),
        "b7d1335953df1cf88abac0ce23b7ecc03ef9db747cd8823175ed0bf8de27d34d"),
    "select_option": (2607, 2616, 12091, 12142, "select_option",
        ('check_mcp_mutation_allowed', 'selected_index', 'No matching <option>'),
        "abf638301b183532897e0a994b640d92a604e723929bf937fe63bfb23f1e5d4c"),
    "wait_for": (2618, 2625, 12253, 12283, "wait_for",
        ('check_mcp_read_allowed', 'poll_mcp_condition_wait', 'Provide at least one'),
        "37ddde4ec531b26c045bdfc4d18bba605a91c7985f73eefc14f0e94fc4595aa1"),
    "list_notifications": (2627, 2644, 12429, 12499, "list_notifications",
        ('is_mcp_notification_origin_allowed', 'remove_all_matching(matches)', 'mcp_vault_quarantine_message'),
        "eecee3793f87c7307a6a7684ab09af0c81e7adee27a3733773ca6fceb0056c4a"),
    "wait_for_notification": (2646, 2679, 12501, 12542, "wait_for_notification",
        ('check_mcp_read_allowed', 'm_mcp_notification_waits', 'Timed out waiting for browser notification'),
        "f7709a2adc5d10dd56bb150586095c068405293b9b5e40f1e233ef64c8764d06"),
    "get_console_logs": (2681, 2689, 12544, 12586, "get_console_logs",
        ('check_mcp_read_allowed', 'logs', 'mcp_vault_quarantine_message'),
        "f465d7b861a9bb8c2e9bd8dfd6ac1fd0c1097035f2052416e6e108badecd03e4"),
    "get_network_requests": (2691, 2700, 12588, 12650, "get_network_requests",
        ('check_mcp_read_allowed', 'entries->clear()', 'mcp_vault_quarantine_message'),
        "a8a608600a826292006d0be0a46c45837101c62f52ead102baf58f5dec07bb88"),
    "capture_network_response": (2702, 2718, 12719, 12874, "capture_network_response",
        ('check_mcp_read_allowed', 'body_truncated', 'No matching finished'),
        "d2eb88bcc1fd5f3a5695e56072e519ca65647ea2df6ca0d227991c7776c64ca2"),
    "add_network_rule": (2720, 2728, 12962, 13078, "add_network_rule",
        ('request_mcp_approval_on_view', 'rule_count', 'Tab document changed'),
        "0bf2bc27cd5be2caaf03122b368284083674516c0255d4ba07201b7adf97e22e"),
    "list_network_rules": (2730, 2736, 13080, 13103, "list_network_rules",
        ('has_full_mcp_network_rule_access', 'rules', 'requires Full MCP'),
        "241fe792c564732adb8945954f59f92814e58be2c829f6429ac426057bae02fa"),
    "clear_network_rules": (2738, 2745, 13105, 13137, "clear_network_rules",
        ('has_full_mcp_network_rule_access', 'remaining', 'requires Full MCP'),
        "f67e008144c9fcd3d0c2d5fb472dc69c6cbb5f3f16afe4a9b3cea13de25b325a"),
    "eval_js": (2747, 2754, 13139, 13186, "evaluate_javascript",
        ('check_mcp_mutation_allowed', '__lb_eval_ok', 'eval_js is disabled'),
        "9b4b660c7cf2b5879002a8c446719e3ec45d2cfac2585d4f7c942673a85deebb"),
    "take_screenshot": (2756, 2763, 13188, 13378, "take_screenshot",
        ('validate_mcp_view_visible', 'image_base64_png', 'refusing unredacted capture'),
        "7f073c1f50523d18067dc807fa194f5cf052dbf38e43d4b062a9e45814764476"),
    "list_flows": (2765, 2768, 13380, 13389, "list_flows",
        ('flow_store()', 'serialize_flow_summary', 'flows'),
        "26215951a8953f1a34fec9a0b7b4add8dda19e1629b6a2f664a4f36c2659f2dc"),
    "get_flow": (2770, 2776, 13391, 13399, "get_flow",
        ('get_flow(flow_id)', 'serialize_flow_definition', 'Flow not found'),
        "7f7e78f4bdbc18e84118bb9dc54787ae3bc398e6632207dadc7448bcf4fd6276"),
    "save_flow": (2789, 2795, 13401, 13423, "save_flow",
        ('flow_store().get_flow', 'saved', 'Cannot overwrite extension-owned'),
        "973a70aa47e49e240a983cd015298eeb737b4e3935eb14661a051ae1cb910669"),
    "delete_flow": (2797, 2803, 13425, 13440, "delete_flow",
        ('flow_store().get_flow', 'delete_flow(flow_id)', 'Failed to delete flow'),
        "1ed086ab9d293f4149521edeeb0cb613c61bdaaca08e4aee9a1c47369bbd4ec7"),
    "run_flow": (2805, 2819, 13442, 13523, "run_flow",
        ('check_mcp_mutation_allowed', 'start_run', 'Invalid inline flow'),
        "83d42c1643f2f6cc5cbe093c181a3ff182910d7ac07ece10c1fd8e8c839299e8"),
    "list_flow_runs": (2821, 2828, 13525, 13544, "list_flow_runs",
        ('check_mcp_read_allowed', 'runs', 'is_view_mcp_secret_tainted'),
        "6307e57a3e61eeeb9b2520bff686dae7f619bf191d3664e7857e08888a709b16"),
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
        "14101acb5b0711964edb86e22f7701bb4ed115435668084342c7a2b6b9cd88ab"),
    "call_page_tool": (2907, 2930, 14014, 14360, "call_page_tool",
        ('check_mcp_mutation_allowed', 'call_page_tool_impl', 'WebMCP document changed'),
        "127ee8fbd56fba480a227ffde99ab4d64f51273db2eced856a672e2ee83867d0"),
    "capture_tab_artifact": (3097, 3156, 14769, 15030, "capture_tab_artifact",
        ('call_page_tool_impl', 'store_and_finish', 'requires tool_name'),
        "488e90fa7819700bf69157300e6df356f3c65d53df70d4bbfafba757599da416"),
    "list_tab_artifacts": (3158, 3168, 15032, 15051, "list_tab_artifacts",
        ('check_mcp_artifact_source_container_allowed', 'artifacts', 'is_mcp_artifact_quarantined'),
        "96b703d7b849f7b157803a84764910c7ec4acab39d092ff0da45bf5fc18e4663"),
    "clear_tab_artifacts": (3170, 3180, 15053, 15079, "clear_tab_artifacts",
        ('m_mcp_paused', 'm_mcp_preview_tokens.clear', 'cleared'),
        "2c7d2d7b7bf9d34ffb025111c3e8709ea2f750a14ce15d309f431d92e6a9063e"),
    "open_artifact_preview": (3266, 3274, 16147, 16281, "open_artifact_preview",
        ('check_mcp_artifact_source_container_allowed', 'preview_url', 'Artifact not found'),
        "4aaae2d9eec2b4b0c704e7ee80f5d7ab531f5182963004ff9b3144a8914230ec"),
    "list_downloads": (3182, 3209, 15426, 15473, "list_downloads",
        ('check_mcp_download_allowed', 'total_matching', 'must be one of'),
        "fd26c917adda230f88b095a9b0d290f5b51afb8a613e9869e2e4497497d7d02f"),
    "wait_for_download": (3211, 3249, 15475, 15584, "wait_for_download",
        ('check_mcp_download_allowed', 'download_status_is_terminal', 'Timed out waiting for download'),
        "dec478e4496af4f25473bcc2d19edf71d87e1d76be835193079b5cdb3baf9afc"),
    "capture_download_artifact": (3251, 3264, 15586, 15732, "capture_download_artifact",
        ('check_mcp_download_allowed', 'artifact_count', 'exceeds 8 MiB'),
        "007c2b1e8c4dc60e67e83416766e9ce0f5c912bc68dd0762ed9483f6c44af20d"),
    "manage_download": (3276, 3285, 15734, 15794, "manage_download",
        ('check_mcp_download_allowed', 'pause_download', 'does not support pause'),
        "0b318d0494eec2d2ab3957dabf10b6273a74ef4ec07deecf0b19329c20a74d56"),
    "inspect_site_manifests": (2932, 2940, 13829, 14012, "inspect_site_manifests",
        ('check_mcp_read_allowed', 'auto_trust_allowed', 'Unexpected manifest'),
        "9d5e93bebf438a38213edc56637d1ac29cb7075bb2cfba98e420be6b7207b29a"),
    "list_skills": (2942, 2959, 16587, 16632, "list_skills_tool",
        ('check_mcp_read_allowed', 'matching_skills_for_url', 'Invalid URL filter'),
        "dda1e31b4fc3b809315d8287de7c53f1b49b9eff2558cdb1249f69692f30a2bb"),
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
        "dec52826157dcd252c2db04f67060a634d0f0c3beca8f5f09611b03cb64ac814"),
    "login_with_credential": (3045, 3095, 17002, 17261, "login_with_credential_tool",
        ('request_mcp_user_approval', 'submitted: true', 'Navigation timeout'),
        "c930345b5332d2ca445f083da1e329da556a9e234649804ff85235450df0c665"),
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
NESTED_SHA256 = "bef36eadd03458365453a5dfc60ca5eccc909a5c62ba3835f13943a02abf3937"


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
            r"(?m)^### `(\w+)`\n\n((?:- [^\n]+\n){5})", cls.doc)}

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
        self.assertIn("`steps lista(objeto)`", nested_block)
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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Compare the native schema export with the documented signatures.")
    parser.add_argument("--export", type=Path, required=True)
    verify_export(parser.parse_args().export, DOCUMENT.read_text(encoding="utf8"))
    print("Validated 71 general, 4 WebMCP and 8 WebMCP with desktop controls.")

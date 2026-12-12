"""Wall presentation config (`_wall_config.py` + the two `dashboard.py` routes).

Keys are ``wall.<name>``; placeholders are plain ``{name}`` parameters passed to ``tr()``. These are
the *read* warnings (a hand-edited file that does not parse, a size tier nobody recognises) and the
one body-level rejection. They reach the frontend as ``warnings`` on the wall payload, so they show up
next to the wall instead of scrolling past in a log.
"""

EN = {
    "wall.line": "line {line}",
    # Read side: a broken file degrades to defaults, it never blanks the wall
    "wall.warn.yaml_invalid": "wall.yaml could not be parsed ({detail}{error}); this run uses the defaults",
    "wall.warn.yaml_not_map": "wall.yaml must hold a mapping at the top level (version / appearance / …); using the defaults",
    "wall.warn.layout_invalid": "wall.layout.json could not be parsed ({error}); drag positions are ignored until it is fixed",
    "wall.warn.bad_theme": "appearance.theme has an unknown value ({value}); using dark",
    "wall.warn.bad_skin": "appearance.skin has an unknown value ({value}); using ihub",
    "wall.warn.bad_packing": "appearance.packing has an unknown value ({value}); using compact",
    "wall.warn.bad_page_mode": "appearance.pageMode has an unknown value ({value}); using fixed",
    "wall.warn.bad_page_nav": "appearance.pageNav has an unknown value ({value}); using bottom",
    "wall.warn.bad_page_rows": "appearance.pageRows must be 0 (fit the window) or 4–12; using 0",
    "wall.warn.bad_size": "{id}: unknown size {value} — use sm, md, lg or full",
    "wall.warn.bad_group": "{id}: group {value} does not exist — the card is drawn outside any frame",
    # Write side
    "wall.warn.stale_base": (
        "wall.yaml changed on disk; its theme / packing / sizes / hidden values were kept and only the "
        "layout was written"
    ),
    "wall.err.body": "the request body must carry a config object",
    "wall.err.body_hint": 'send {"config": {…}} — the same shape GET /api/dashboard/wall returns',
}

ZH = {
    "wall.line": "第 {line} 行",
    "wall.warn.yaml_invalid": "wall.yaml 解析失败（{detail}{error}），本次按默认值运行",
    "wall.warn.yaml_not_map": "wall.yaml 顶层要是一个映射（version / appearance / …），本次按默认值运行",
    "wall.warn.layout_invalid": "wall.layout.json 解析失败（{error}）；修好之前忽略拖拽坐标",
    "wall.warn.bad_theme": "appearance.theme 的值不认识（{value}），用 dark",
    "wall.warn.bad_skin": "appearance.skin 的值不认识（{value}），用 ihub",
    "wall.warn.bad_packing": "appearance.packing 的值不认识（{value}），用 compact",
    "wall.warn.bad_page_mode": "appearance.pageMode 的值不认识（{value}），用 fixed",
    "wall.warn.bad_page_nav": "appearance.pageNav 的值不认识（{value}），用 bottom",
    "wall.warn.bad_page_rows": "appearance.pageRows 只能是 0（按窗口高度）或 4~12，用 0",
    "wall.warn.bad_size": "{id} 的 size 不认识：{value}（用 sm / md / lg / full）",
    "wall.warn.bad_group": "{id} 声明的分组 {value} 不存在——这张卡按散卡画",
    "wall.warn.stale_base": "wall.yaml 在磁盘上被改过；这次保留了它的 theme / packing / sizes / hidden，只写了布局",
    "wall.err.body": "请求体要带 config 对象",
    "wall.err.body_hint": '发 {"config": {…}}，字段和 GET /api/dashboard/wall 返回的一样',
}

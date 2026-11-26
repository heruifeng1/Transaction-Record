/**
 * PineRuntime —— 本地 TradingView Charting Library 的 Pine Script v5 子集引擎
 *
 * 背景：本库内置 pineEditorApi / Pine 编译器为未实现的桩（stub），但保留了
 *   - custom_indicators_getter(PineJS)（widget 构造时调用一次）
 *   - StudyScript：`function(ctx){...}`，库会在“元数据阶段”和“逐根计算阶段”各调用一次
 * 因此本模块实现一个 Pine v5 子集的 词法/语法解析器 + 解释器：
 *   - 指标脚本：转译为 StudyScript 函数，走 TradingView 原生 PineJS 引擎渲染
 *   - 策略脚本：同一棵 AST 用“数组后端”逐根回测（市价单下一根开盘成交），产出交易/权益/买卖标记
 *
 * 支持子集：
 *   - indicator() / strategy() 声明（title/shorttitle/overlay/format/precision/资金与佣金参数）
 *   - input.int/float/bool/string/source/symbol/color（含命名参数 minval/maxval/step/options/group）
 *   - ta.sma/ema/rma/wma/vwma/swma/change/cum/correlation/highest/lowest/highestbars/lowestbars
 *     /stdev/dev/variance/roc/percentrank/rising/falling/cross/crossover/crossunder/rsi/atr/tr
 *     /sum/linreg/sar/alma/stoch/tsi/median/range/macd/momentum/vwap
 *   - math.* / max/min/abs/... 与 na/nz/fixnan/tostring
 *   - plot/hline/plotshape/plotchar/plotarrow/fill/bgcolor/barcolor/alertcondition
 *   - series 索引（close[1]）、var 状态变量、if/else、?:、and/or/not、算术与比较
 *   - strategy.entry/exit/close/cancel/order、strategy.position_size/equity/initial_capital
 *   - 表达式函数：`fnName(a, b) => 表达式`
 */
(function (global) {
  "use strict";

  // ================================================================ 基础

  function PineError(message, line, col) {
    var e = new Error(message);
    e.name = "PineError";
    e.line = line || 0;
    e.col = col || 0;
    return e;
  }

  function isNum(v) { return typeof v === "number"; }
  function isBool(v) { return typeof v === "boolean"; }
  function isStr(v) { return typeof v === "string"; }
  function toFixedNum(v) { return (isNum(v) && isFinite(v)) ? v : NaN; }

  // 标准颜色（TradingView Pine 常用色）
  var COLOR_NAMES = {
    "aqua": "#00BCD4", "black": "#000000", "blue": "#2962FF", "fuchsia": "#E91E63",
    "gray": "#787B86", "green": "#4CAF50", "lime": "#00E676", "maroon": "#880E4F",
    "navy": "#0D47A1", "olive": "#808000", "orange": "#FF9800", "purple": "#9C27B0",
    "red": "#F23645", "silver": "#B0BEC5", "teal": "#00897B", "white": "#FFFFFF",
    "yellow": "#FFEB3B", "blue_100": "#BBDEFB", "blue_200": "#90CAF9", "blue_300": "#64B5F6",
    "green_100": "#C8E6C9", "green_200": "#A5D6A7", "green_300": "#81C784",
    "red_100": "#FFCDD2", "red_200": "#EF9A9A", "red_300": "#E57373",
    "orange_100": "#FFE0B2", "orange_200": "#FFCC80", "orange_300": "#FFB74D"
  };

  function colorNew(color, transp) {
    var hex = String(color || "#000000");
    if (!/^#/.test(hex)) hex = COLOR_NAMES[hex] || "#000000";
    var t = isNum(transp) ? Math.max(0, Math.min(100, transp)) : 0;
    if (t === 0) return hex;
    // TradingView 图表库不认 8 位 hex（#RRGGBBAA），转成 rgba() 表示透明度
    var r = parseInt(hex.slice(1, 3), 16) || 0;
    var g = parseInt(hex.slice(3, 5), 16) || 0;
    var b = parseInt(hex.slice(5, 7), 16) || 0;
    var a = Math.round((100 - t) * 255 / 100);
    return "rgba(" + r + "," + g + "," + b + "," + a + ")";
  }

  function colorRgb(r, g, b, transp) {
    var R = Math.max(0, Math.min(255, Math.round(r || 0)));
    var G = Math.max(0, Math.min(255, Math.round(g || 0)));
    var B = Math.max(0, Math.min(255, Math.round(b || 0)));
    var hex = "#" + [R, G, B].map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
    return colorNew(hex, transp);
  }

  function buildColorObject() {
    var c = { __pineNamespace: true };
    Object.keys(COLOR_NAMES).forEach(function (k) { c[k] = COLOR_NAMES[k]; });
    c.new = function (args, named) { return colorNew(args[0], args[1]); };
    c.rgb = function (args) { return colorRgb(args[0], args[1], args[2], args[3]); };
    return c;
  }

  // Pine 线型常量（metainfo linestyle：0 实线 / 1 点线 / 2 虚线）
  var LINE_STYLE = { style_solid: 0, style_dotted: 1, style_dashed: 2 };
  // Pine plot 样式 -> metainfo plottype
  var PLOT_STYLE_MAP = {
    "plot.style_line": "line", "plot.style_histogram": "histogram", "plot.style_cross": "cross",
    "plot.style_area": "area", "plot.style_columns": "columns", "plot.style_circles": "circles",
    "plot.style_stepline": "step_line", "plot.style_linebr": "line_with_breaks",
    "plot.style_areabr": "area_with_breaks"
  };
  // 库内 defaults.styles[id].plottype 需要数值枚举（0 线 / 1 柱 / 2 交叉 / 3 面积 / 4 列 / 5 圆点 / 6 阶梯 / 7 断线 / 8 断裂面积）
  var PLOTTYPE_CODE = {
    "line": 0, "histogram": 1, "cross": 2, "area": 3, "columns": 4,
    "circles": 5, "step_line": 6, "line_with_breaks": 7, "area_with_breaks": 8
  };
  var DISPLAY_MAP = { "display.none": "none", "display.all": "all" };

  // ================================================================ 词法分析

  function tokenize(src) {
    // 先剔除块注释（保留换行，保证行列号正确）
    src = String(src || "").replace(/\r\n?/g, "\n");
    src = src.replace(/\/\*[\s\S]*?\*\//g, function (m) {
      return m.replace(/[^\n]/g, " ");
    });
    var lines = src.split("\n");
    var tokens = [];
    var indentStack = [0];
    var pendingIndent = null;
    var error = null;

    function emit(type, value, line, col) {
      tokens.push({ type: type, value: value, line: line, col: col });
    }

    function tokenizeLine(content, lineNo) {
      var i = 0, n = content.length;
      while (i < n) {
        var ch = content[i];
        // 行注释
        if (ch === "/" && content[i + 1] === "/") break;
        // 空白
        if (/\s/.test(ch)) { i++; continue; }
        // 数字
        if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(content[i + 1] || ""))) {
          var numRe = /^(\d+(\.\d+)?|\.\d+)/.exec(content.slice(i));
          if (numRe) {
            emit("NUMBER", parseFloat(numRe[0]), lineNo, i);
            i += numRe[0].length;
            continue;
          }
        }
        // 字符串
        if (ch === "'" || ch === "\"") {
          var quote = ch, j = i + 1, out = "";
          var closed = false;
          while (j < n) {
            if (content[j] === "\\" && j + 1 < n) {
              var esc = content[j + 1];
              out += esc === "n" ? "\n" : esc === "t" ? "\t" : esc === "\\" ? "\\" : esc === "'" ? "'" : esc === "\"" ? "\"" : esc;
              j += 2;
            } else if (content[j] === quote) {
              closed = true;
              j++;
              break;
            } else {
              out += content[j];
              j++;
            }
          }
          if (!closed) {
            error = PineError("字符串未闭合", lineNo, i);
            return;
          }
          emit("STRING", out, lineNo, i);
          i = j;
          continue;
        }
        // 标识符 / 关键字
        if (/[A-Za-z_]/.test(ch)) {
          var m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(content.slice(i));
          emit("IDENT", m[0], lineNo, i);
          i += m[0].length;
          continue;
        }
        // 运算符
        var two = content.slice(i, i + 2);
        if (two === ":=" || two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "=>" ||
            two === "+=" || two === "-=" || two === "*=" || two === "/=" || two === "%=") {
          emit("OP", two, lineNo, i);
          i += 2;
          continue;
        }
        if ("=+-*/%()[].,?:<>".indexOf(ch) >= 0) {
          emit("OP", ch, lineNo, i);
          i++;
          continue;
        }
        error = PineError("无法识别的字符 '" + ch + "'", lineNo, i);
        return;
      }
    }

    var bracketDepth = 0;
    var prevContinues = false;
    for (var li = 0; li < lines.length; li++) {
      var raw = lines[li];
      var indent = 0;
      while (indent < raw.length && (raw[indent] === " " || raw[indent] === "\t")) {
        indent += raw[indent] === "\t" ? 4 : 1;
      }
      var content = raw.slice(indent);
      var trimmed = content.trim();
      if (!trimmed) continue;

      // 缩进栈：仅新语句行参与缩进判断；括号/运算符续行属于上一逻辑行，不改变缩进层级
      if (!prevContinues) {
        if (indent > indentStack[indentStack.length - 1]) {
          emit("INDENT", null, li + 1, indent);
          indentStack.push(indent);
        } else {
          while (indentStack.length > 1 && indent < indentStack[indentStack.length - 1]) {
            emit("DEDENT", null, li + 1, indent);
            indentStack.pop();
          }
          if (indent !== indentStack[indentStack.length - 1]) {
            error = PineError("缩进不匹配", li + 1, indent);
            break;
          }
        }
      }

      var before = tokens.length;
      var depthBefore = bracketDepth;
      tokenizeLine(trimmed, li + 1);
      if (error) break;

      // 更新括号深度：统计该行未闭合的 ( [ 
      var d = 0;
      for (var k = before; k < tokens.length; k++) {
        if (tokens[k].type === "OP" && (tokens[k].value === "(" || tokens[k].value === "[")) d++;
        if (tokens[k].type === "OP" && (tokens[k].value === ")" || tokens[k].value === "]")) d--;
      }
      bracketDepth += d;

      // 行尾：若括号未闭合或行尾是运算符/逗号，则不产生 NEWLINE（续行）
      var lastTok = tokens[tokens.length - 1];
      var contOps = { "+": 1, "-": 1, "*": 1, "/": 1, "%": 1, ",": 1, ".": 1, "?": 1, ":": 1, "=": 1, "<": 1, ">": 1, "and": 1, "or": 1, "not": 1 };
      var continues = bracketDepth > 0 || (lastTok && lastTok.value !== null && lastTok.value !== undefined && contOps[lastTok.value]);
      prevContinues = continues;
      if (!continues) emit("NEWLINE", null, li + 1, indent);
    }

    while (indentStack.length > 1) {
      emit("DEDENT", null, lines.length, 0);
      indentStack.pop();
    }
    emit("EOF", null, lines.length + 1, 0);
    return { tokens: tokens, error: error };
  }

  // ================================================================ 语法分析

  function Parser(tokens) {
    this.tokens = tokens;
    this.pos = 0;
  }
  Parser.prototype.peek = function () { return this.tokens[this.pos]; };
  Parser.prototype.next = function () {
    var t = this.tokens[this.pos];
    if (this.pos < this.tokens.length - 1) this.pos++;
    return t;
  };
  Parser.prototype.expect = function (type, value) {
    var t = this.peek();
    if (!t) return null;
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw PineError("期望 " + (value !== undefined ? "'" + value + "'" : type) + "，实际为 '" + (t.value === null ? "" : t.value) + "'", t.line, t.col);
    }
    return this.next();
  };
  Parser.prototype.skipNewlines = function () {
    while (this.peek() && this.peek().type === "NEWLINE") this.next();
  };
  Parser.prototype.isIdent = function (name) {
    var t = this.peek();
    return !!(t && t.type === "IDENT" && t.value === name);
  };
  Parser.prototype.parseProgram = function () {
    var statements = [];
    this.skipNewlines();
    while (this.peek().type !== "EOF") {
      if (this.peek().type === "DEDENT") {
        var dt = this.next();
        throw PineError("多余的缩进结束", dt.line, dt.col);
      }
      var stmt = this.parseStatement();
      if (stmt) statements.push(stmt);
      // switch 表达式作为赋值的 RHS 时按块级语句处理（parseSwitch 已消费块尾 DEDENT）
      var isSwitchLhs = (stmt && stmt.type === "VarDecl" && stmt.init && stmt.init.type === "SwitchExpr") ||
                        (stmt && stmt.type === "Assign" && stmt.expr && stmt.expr.type === "SwitchExpr");
      if (stmt && stmt.type !== "IfStmt" && stmt.type !== "ForStmt" && stmt.type !== "FnDecl" && !isSwitchLhs) {
        // 语句必须由 NEWLINE / DEDENT / EOF 结束
        var t = this.peek();
        if (t && t.type === "NEWLINE") {
          this.next();
        } else if (t && t.type !== "DEDENT" && t.type !== "EOF") {
          throw PineError("意外的标记 '" + (t.value === null ? "" : t.value) + "'", t.line, t.col);
        }
      }
      this.skipNewlines();
    }
    return { type: "Program", statements: statements };
  };
  Parser.prototype.parseStatement = function () {
    var t = this.peek();
    if (!t) return null;
    if (t.type === "INDENT") throw PineError("意外的缩进", t.line, t.col);

    if (this.isIdent("var")) {
      return this.parseVarDecl(true);
    }
    if (this.isIdent("if")) {
      return this.parseIf();
    }
    if (this.isIdent("for")) {
      return this.parseFor();
    }
    // 元组声明 [a, b] = ...
    if (t.type === "OP" && t.value === "[") {
      return this.parseTupleDecl();
    }
    if (t.type === "IDENT") {
      // 带类型的声明：float x = ... / var array<float> x = ...
      if (this.skipTypeAnn()) {
        var tt2 = this.peek();
        if (tt2 && tt2.type === "OP" && tt2.value === ":=") {
          var id2 = this.next();
          this.next(); // :=
          var expr2 = this.parseExpr();
          return { type: "Assign", name: id2.value, expr: expr2, line: id2.line, col: id2.col };
        }
        return this.parseVarDecl(false);
      }
      // 函数定义：name(a, b) => expr
      var next2 = this.tokens[this.pos + 1];
      if (next2 && next2.type === "OP" && next2.value === "(") {
        // 向前看是否有 =>（函数定义）
        var save = this.pos;
        this.next(); // name
        this.next(); // (
        var paramOk = true;
        while (this.peek().value !== ")" ) {
          if (this.peek().type !== "IDENT") { paramOk = false; break; }
          this.next();
          if (this.peek().type === "OP" && this.peek().value === ",") this.next();
        }
        if (paramOk && this.peek().type === "OP" && this.peek().value === ")") this.next();
        var arrow = this.peek();
        if (arrow && arrow.type === "OP" && arrow.value === "=>") {
          this.pos = save;
          return this.parseFnDecl();
        }
        this.pos = save;
      }
      // 赋值 / 声明
      var nt = this.tokens[this.pos + 1];
      if (nt && nt.type === "OP" && nt.value === ":=") {
        var id = this.next();
        this.next(); // :=
        var expr = this.parseExpr();
        if (expr && expr.type === "SwitchExpr") {
          var dt2 = this.peek();
          if (dt2 && dt2.type === "DEDENT") this.next();
        }
        return { type: "Assign", name: id.value, expr: expr, line: id.line, col: id.col };
      }
      if (nt && nt.type === "OP" && nt.value === "=") {
        return this.parseVarDecl(false);
      }
      // 复合赋值：x += expr / x -= expr / x *= expr / x /= expr / x %= expr
      if (nt && nt.type === "OP" && (nt.value === "+=" || nt.value === "-=" || nt.value === "*=" || nt.value === "/=" || nt.value === "%=")) {
        var ida = this.next();
        var augOp = this.next().value;
        var rhs = this.parseExpr();
        return {
          type: "Assign",
          name: ida.value,
          expr: {
            type: "Binary",
            op: augOp[0],
            left: { type: "Ident", name: ida.value, line: ida.line, col: ida.col },
            right: rhs,
            line: ida.line
          },
          line: ida.line, col: ida.col
        };
      }
      // 表达式语句（调用）
      var e = this.parseExpr();
      if (e.type === "Call" || this.inFnBody) return { type: "ExprStmt", expr: e, line: e.line, col: e.col };
      throw PineError("语句必须以声明或函数调用开头", t.line, t.col);
    }
    if (t.type === "OP" && t.value === "(" && this.inFnBody) {
      var pe = this.parseExpr();
      return { type: "ExprStmt", expr: pe, line: pe.line, col: pe.col };
    }
    throw PineError("无法解析的语句", t.line, t.col);
  };
  var TYPE_KEYWORDS = { int: 1, float: 1, bool: 1, string: 1, color: 1, line: 1, label: 1, box: 1, table: 1, array: 1, matrix: 1, map: 1, plot: 1, hline: 1, series: 1, simple: 1, const: 1, varip: 1 };
  Parser.prototype.skipTypeAnn = function () {
    var t = this.peek();
    if (!t || t.type !== "IDENT" || !TYPE_KEYWORDS[t.value]) return false;
    var save = this.pos;
    var toks = this.tokens;
    var i = this.pos + 1;
    if (toks[i] && toks[i].type === "OP" && toks[i].value === "<") {
      var depth = 0;
      i++;
      while (i < toks.length) {
        if (toks[i].type === "OP" && toks[i].value === "<") depth++;
        else if (toks[i].type === "OP" && toks[i].value === ">") {
          depth--;
          if (depth === 0) { i++; break; }
        } else if (toks[i].type !== "IDENT" && toks[i].type !== "OP") { this.pos = save; return false; }
        i++;
      }
      if (depth !== 0) { this.pos = save; return false; }
    }
    // 数组类型后缀：line[] / float[] 等
    while (toks[i] && toks[i].type === "OP" && toks[i].value === "[") {
      if (toks[i + 1] && toks[i + 1].type === "OP" && toks[i + 1].value === "]") {
        i += 2;
      } else { this.pos = save; return false; }
    }
    if (toks[i] && toks[i].type === "IDENT" && toks[i + 1] && toks[i + 1].type === "OP" &&
        (toks[i + 1].value === "=" || toks[i + 1].value === ":=")) {
      this.pos = i;
      return true;
    }
    this.pos = save;
    return false;
  };
  Parser.prototype.parseVarDecl = function (isVar) {
    var kw = isVar ? this.next() : null; // var（若有）
    this.skipTypeAnn(); // 可选类型注解：var float x = ... / var array<float> x = ...
    var nameTok = this.expect("IDENT");
    var eq = this.expect("OP", "=");
    var expr = this.parseExpr();
    // switch 表达式作为 init 时，块结束的 DEDENT 由本层消费（parseSwitch 不吞）
    if (expr && expr.type === "SwitchExpr") {
      var tt = this.peek();
      if (tt && tt.type === "DEDENT") this.next();
    }
    return { type: "VarDecl", name: nameTok.value, isVar: isVar, init: expr, line: kw ? kw.line : nameTok.line, col: kw ? kw.col : nameTok.col };
  };
  Parser.prototype.parseTupleDecl = function () {
    var lb = this.next(); // [
    var names = [];
    while (this.peek().type !== "OP" || this.peek().value !== "]") {
      if (this.peek().type !== "IDENT") throw PineError("期望变量名", this.peek().line, this.peek().col);
      names.push(this.next().value);
      if (this.peek().type === "OP" && this.peek().value === ",") this.next();
    }
    this.next(); // ]
    this.expect("OP", "=");
    var expr = this.parseExpr();
    return { type: "TupleDecl", names: names, init: expr, line: lb.line, col: lb.col };
  };
  Parser.prototype.parseFnDecl = function () {
    var nameTok = this.expect("IDENT");
    this.expect("OP", "(");
    var params = [];
    while (this.peek().type !== "OP" || this.peek().value !== ")") {
      if (this.peek().type !== "IDENT") throw PineError("期望参数名", this.peek().line, this.peek().col);
      params.push(this.next().value);
      if (this.peek().type === "OP" && this.peek().value === ",") this.next();
    }
    this.expect("OP", ")");
    var arrow = this.expect("OP", "=>");
    var t = this.peek();
    var body;
    if (t && t.type === "NEWLINE") {
      // 函数体可另起一行（缩进单表达式或语句块）
      this.next();
      var ind = this.peek();
      if (ind.type !== "INDENT") throw PineError("函数体必须另起一行并缩进", ind.line, ind.col);
      this.next();
      var savedFnBody = this.inFnBody;
      this.inFnBody = true;
      body = this.parseBlock();
      this.inFnBody = savedFnBody;
    } else {
      body = this.parseExpr();
    }
    return { type: "FnDecl", name: nameTok.value, params: params, body: body, line: nameTok.line, col: nameTok.col };
  };
  Parser.prototype.parseFor = function () {
    var forTok = this.next(); // for
    var nameTok = this.expect("IDENT");
    this.expect("OP", "=");
    var start = this.parseExpr();
    if (!this.isIdent("to")) {
      throw PineError("期望 'to'，实际为 '" + (this.peek().value === null ? "" : this.peek().value) + "'", this.peek().line, this.peek().col);
    }
    this.next(); // to
    var end = this.parseExpr();
    var step = null;
    if (this.isIdent("by")) {
      this.next(); // by
      step = this.parseExpr();
    }
    this.expectNewlineIndent();
    var body = this.parseBlock();
    return { type: "ForStmt", varName: nameTok.value, start: start, end: end, step: step, body: body, line: forTok.line, col: forTok.col };
  };
  Parser.prototype.parseIf = function () {
    var ifTok = this.next(); // if
    var branches = [];
    var cond = this.parseExpr();
    this.expectNewlineIndent();
    var block = this.parseBlock();
    branches.push({ cond: cond, block: block, line: ifTok.line });
    while (this.isIdent("else")) {
      this.next();
      if (this.isIdent("if")) {
        this.next();
        var c2 = this.parseExpr();
        this.expectNewlineIndent();
        var b2 = this.parseBlock();
        branches.push({ cond: c2, block: b2, line: ifTok.line });
      } else {
        this.expectNewlineIndent();
        var b3 = this.parseBlock();
        branches.push({ cond: null, block: b3, line: ifTok.line });
        break;
      }
    }
    return { type: "IfStmt", branches: branches, line: ifTok.line };
  };
  Parser.prototype.expectNewlineIndent = function () {
    var t = this.peek();
    if (t.type === "NEWLINE") this.next();
    var ind = this.peek();
    if (ind.type !== "INDENT") throw PineError("条件块必须另起一行并缩进", ind.line, ind.col);
    this.next();
  };
  Parser.prototype.parseBlock = function () {
    var stmts = [];
    this.skipNewlines();
    while (this.peek().type !== "DEDENT" && this.peek().type !== "EOF") {
      var s = this.parseStatement();
      if (s) stmts.push(s);
      if (s && s.type !== "IfStmt" && s.type !== "ForStmt" && s.type !== "FnDecl") {
        var t = this.peek();
        if (t && t.type === "NEWLINE") this.next();
        else if (t && t.type !== "DEDENT" && t.type !== "EOF") {
          throw PineError("意外的标记 '" + (t.value === null ? "" : t.value) + "'", t.line, t.col);
        }
      }
      this.skipNewlines();
    }
    if (this.peek().type === "DEDENT") this.next();
    return stmts;
  };

  // ---------------- 表达式 ----------------

  Parser.prototype.parseExpr = function () {
    // Pine v5 switch 表达式（可作赋值 RHS）：switch <subject> \n <v> => <r> ... [=> <default>]
    var t = this.peek();
    if (t && t.type === "IDENT" && t.value === "switch") return this.parseSwitch();
    return this.parseTernary();
  };
  Parser.prototype.skipLineBreaksAndIndent = function () {
    for (;;) {
      var t = this.peek();
      // DEDENT 是块结束标记，留给调用方判断，不能吞
      if (t && (t.type === "NEWLINE" || t.type === "INDENT")) this.next();
      else break;
    }
  };
  Parser.prototype.parseSwitch = function () {
    var kw = this.next(); // switch
    var subject = null;
    var t = this.peek();
    // subject 可省略（纯布尔 switch）；跨行分支前若直接是换行/缩进则无 subject
    if (!(t && (t.type === "NEWLINE" || t.type === "INDENT" || t.type === "DEDENT"))) {
      subject = this.parseExpr();
    }
    this.skipLineBreaksAndIndent();
    var branches = [];
    var defaultResult = null;
    for (;;) {
      var bt = this.peek();
      if (!bt || bt.type === "EOF") break;
      if (bt.type === "DEDENT") { this.next(); break; } // 块结束（DEDENT 由本层消费，后续语句按块级处理）
      if (bt.type === "OP" && bt.value === "=>") {
        // 默认分支：=> expr
        this.next();
        defaultResult = this.parseExpr();
      } else {
        var value = this.parseExpr();
        var arrow = this.peek();
        if (!(arrow && arrow.type === "OP" && arrow.value === "=>")) {
          throw PineError("switch 分支需要 '=>'", bt ? bt.line : kw.line);
        }
        this.next();
        var result = this.parseExpr();
        branches.push({ value: value, result: result });
      }
      this.skipLineBreaksAndIndent();
      t = this.peek();
      if (!t || t.type === "EOF") break;
      if (t.type === "DEDENT") { this.next(); break; } // 块结束
    }
    return { type: "SwitchExpr", subject: subject, branches: branches, default: defaultResult, line: kw.line, col: kw.col };
  };
  Parser.prototype.parseTernary = function () {
    var cond = this.parseLogicalOr();
    var t = this.peek();
    if (t && t.type === "OP" && t.value === "?") {
      this.next();
      var thenE = this.parseExpr();
      this.expect("OP", ":");
      var elseE = this.parseExpr();
      return { type: "Ternary", cond: cond, then: thenE, else: elseE, line: cond.line };
    }
    return cond;
  };
  Parser.prototype.parseLogicalOr = function () {
    var left = this.parseLogicalAnd();
    while (this.isIdent("or")) {
      var op = this.next();
      var right = this.parseLogicalAnd();
      left = { type: "Logical", op: "or", left: left, right: right, line: op.line };
    }
    return left;
  };
  Parser.prototype.parseLogicalAnd = function () {
    var left = this.parseNot();
    while (this.isIdent("and")) {
      var op = this.next();
      var right = this.parseNot();
      left = { type: "Logical", op: "and", left: left, right: right, line: op.line };
    }
    return left;
  };
  Parser.prototype.parseNot = function () {
    if (this.isIdent("not")) {
      var op = this.next();
      return { type: "Unary", op: "not", operand: this.parseNot(), line: op.line };
    }
    return this.parseComparison();
  };
  Parser.prototype.parseComparison = function () {
    var left = this.parseAdditive();
    var t = this.peek();
    while (t && t.type === "OP" && ["==", "!=", "<", ">", "<=", ">="].indexOf(t.value) >= 0) {
      var op = this.next();
      var right = this.parseAdditive();
      left = { type: "Binary", op: op.value, left: left, right: right, line: op.line };
      t = this.peek();
    }
    return left;
  };
  Parser.prototype.parseAdditive = function () {
    var left = this.parseMultiplicative();
    var t = this.peek();
    while (t && t.type === "OP" && (t.value === "+" || t.value === "-")) {
      var op = this.next();
      var right = this.parseMultiplicative();
      left = { type: "Binary", op: op.value, left: left, right: right, line: op.line };
      t = this.peek();
    }
    return left;
  };
  Parser.prototype.parseMultiplicative = function () {
    var left = this.parseUnary();
    var t = this.peek();
    while (t && t.type === "OP" && (t.value === "*" || t.value === "/" || t.value === "%")) {
      var op = this.next();
      var right = this.parseUnary();
      left = { type: "Binary", op: op.value, left: left, right: right, line: op.line };
      t = this.peek();
    }
    return left;
  };
  Parser.prototype.parseUnary = function () {
    var t = this.peek();
    if (t && t.type === "OP" && t.value === "-") {
      this.next();
      return { type: "Unary", op: "-", operand: this.parseUnary(), line: t.line };
    }
    return this.parsePostfix();
  };
  Parser.prototype.parsePostfix = function () {
    var expr = this.parsePrimary();
    for (;;) {
      var t = this.peek();
      if (!t) break;
      if (t.type === "OP" && t.value === ".") {
        this.next();
        var prop = this.expect("IDENT");
        expr = { type: "Member", obj: expr, prop: prop.value, line: expr.line };
      } else if (t.type === "OP" && t.value === "(") {
        this.next();
        var args = [];
        if (!(this.peek().type === "OP" && this.peek().value === ")")) {
          for (;;) {
            var arg = this.parseArg();
            args.push(arg);
            if (this.peek().type === "OP" && this.peek().value === ",") { this.next(); continue; }
            break;
          }
        }
        this.expect("OP", ")");
        expr = { type: "Call", callee: expr, args: args, line: expr.line };
      } else if (t.type === "OP" && t.value === "[") {
        this.next();
        var idx = this.parseExpr();
        this.expect("OP", "]");
        expr = { type: "Index", base: expr, index: idx, line: expr.line };
      } else {
        break;
      }
    }
    return expr;
  };
  Parser.prototype.parseArg = function () {
    var t = this.peek();
    // 命名参数：IDENT 后紧跟 '='（且不是 ==）
    if (t && t.type === "IDENT") {
      var nt = this.tokens[this.pos + 1];
      if (nt && nt.type === "OP" && nt.value === "=") {
        var name = this.next();
        this.next(); // =
        var val = this.parseExpr();
        return { name: name.value, value: val };
      }
    }
    return { name: null, value: this.parseExpr() };
  };
  Parser.prototype.parsePrimary = function () {
    var t = this.peek();
    if (!t) throw PineError("意外的文件结尾", 0, 0);
    if (t.type === "NUMBER") {
      this.next();
      return { type: "Literal", value: t.value, line: t.line };
    }
    if (t.type === "STRING") {
      this.next();
      return { type: "Literal", value: t.value, line: t.line };
    }
    if (t.type === "IDENT") {
      this.next();
      if (t.value === "true") return { type: "Literal", value: true, line: t.line };
      if (t.value === "false") return { type: "Literal", value: false, line: t.line };
      return { type: "Ident", name: t.value, line: t.line };
    }
    if (t.type === "OP" && t.value === "(") {
      this.next();
      var e = this.parseExpr();
      this.expect("OP", ")");
      return e;
    }
    if (t.type === "OP" && t.value === "[") {
      // 数组字面量 [a, b, c]（用于 input.options 等）
      this.next();
      var elems = [];
      if (!(this.peek().type === "OP" && this.peek().value === "]")) {
        for (;;) {
          elems.push(this.parseExpr());
          if (this.peek().type === "OP" && this.peek().value === ",") { this.next(); continue; }
          break;
        }
      }
      this.expect("OP", "]");
      return { type: "ArrayLit", elements: elems, line: t.line, col: t.col };
    }
    throw PineError("无法解析的表达式，标记为 '" + (t.value === null ? "" : t.value) + "'", t.line, t.col);
  };

  function parse(src) {
    var lex = tokenize(src);
    if (lex.error) return { ast: null, error: lex.error };
    var p = new Parser(lex.tokens);
    try {
      var ast = p.parseProgram();
      return { ast: ast, error: null };
    } catch (e) {
      return { ast: null, error: e };
    }
  }

  // ================================================================ 元数据收集器（对应库内 ES 类）


  // ================================================================ 命名空间工厂（line/label/array/box/timeframe/str）

  // 官方形参顺序（line.new / label.new / box.new）
  var LINE_NEW_PARAMS = ["x1", "y1", "x2", "y2", "xloc", "color", "width", "style", "extend", "editable", "show_last", "display", "force_overlay"];
  var LABEL_NEW_PARAMS = ["x", "y", "text", "xloc", "yloc", "color", "style", "textcolor", "size", "textalign", "tooltip", "text_font_family", "force_overlay"];
  var BOX_NEW_PARAMS = ["left", "top", "right", "bottom", "border_color", "border_width", "border_style", "extend", "xloc", "bgcolor", "text", "text_size", "text_color", "text_halign", "text_valign", "text_wrap", "text_font_family", "force_overlay"];

  // 超过 max_lines_count / max_labels_count / max_boxes_count 时删除最早创建的对象（官方行为）
  function evictDrawings(backend, kind) {
    if (!backend || !backend._drawings) return;
    var all = backend._drawings[kind];
    if (!all) return;
    var lim = backend.drawingLimit ? backend.drawingLimit(kind) : 50;
    while (all.length > lim) {
      var oldObj = all.shift();
      if (!oldObj) continue;
      oldObj._pineDeleted = true;
      if (oldObj.__siteArr) {
        var k = oldObj.__siteArr.indexOf(oldObj);
        if (k >= 0) oldObj.__siteArr.splice(k, 1);
      }
    }
  }

  function makeArrayNamespace(conv) {
    // 变量经 lookupIdent 返回的是系列容器（有 get/set），数组值在容器内，需解包
    function asArr(v) {
      if (v && typeof v.get === "function" && typeof v.set === "function" && !Array.isArray(v)) {
        try { var x = v.get(0); return Array.isArray(x) ? x : []; } catch (e) { return []; }
      }
      return Array.isArray(v) ? v : [];
    }
    function arrNew(args) {
      var n = 0;
      try { n = Math.max(0, Math.round(conv(args[0])) || 0); } catch (e) { n = 0; }
      var out = [];
      for (var i = 0; i < n; i++) out.push(args.length > 1 ? args[1] : 0);
      return out;
    }
    function idx(a) { try { return Math.round(conv(a[1])) || 0; } catch (e) { return 0; } }
    function sumOf(arr) { var s = 0, c = 0; for (var i = 0; i < arr.length; i++) { try { var v = conv(arr[i]); if (isFinite(v)) { s += v; c++; } } catch (e) {} } return c ? s : NaN; }
    return {
      __pineNamespace: true,
      // 解析器把 array.new<float>(n) 解析为成员 new（泛型参数单独处理），统一走 arrNew
      new: arrNew,
      new_int: arrNew, new_float: arrNew, new_bool: arrNew, new_string: arrNew, new_color: arrNew,
      new_line: arrNew, new_label: arrNew, new_box: arrNew, new_table: arrNew,
      get: function (a) { var arr = a[0] || []; return arr[idx(a)]; },
      set: function (a) { var arr = a[0] || []; arr[idx(a)] = a[2]; },
      size: function (a) { return asArr(a[0]).length; },
      push: function (a) { asArr(a[0]).push(a[1]); },
      pop: function (a) { return asArr(a[0]).pop(); },
      shift: function (a) { return asArr(a[0]).shift(); },
      unshift: function (a) { asArr(a[0]).unshift(a[1]); },
      insert: function (a) { asArr(a[0]).splice(idx(a), 0, a[2]); },
      remove: function (a) { return asArr(a[0]).splice(idx(a), 1)[0]; },
      clear: function (a) { if (a[0]) asArr(a[0]).length = 0; },
      includes: function (a) { return asArr(a[0]).indexOf(a[1]) >= 0; },
      indexof: function (a) { return asArr(a[0]).indexOf(a[1]); },
      sum: function (a) { return sumOf(asArr(a[0])); },
      avg: function (a) { var arr = a[0] || []; return arr.length ? sumOf(arr) / arr.length : NaN; },
      min: function (a) { var arr = a[0] || []; var m = NaN; for (var i = 0; i < arr.length; i++) { try { var v = conv(arr[i]); if (isFinite(v) && (isNaN(m) || v < m)) m = v; } catch (e) {} } return m; },
      max: function (a) { var arr = a[0] || []; var m = NaN; for (var i = 0; i < arr.length; i++) { try { var v = conv(arr[i]); if (isFinite(v) && (isNaN(m) || v > m)) m = v; } catch (e) {} } return m; },
      copy: function (a) { return asArr(a[0]).slice(); },
      fill: function (a) { var arr = asArr(a[0]); for (var i = 0; i < arr.length; i++) arr[i] = a[1]; },
      median: function (a) {
        var arr = asArr(a[0]).slice().sort(function (x, y) { return conv(x) - conv(y); });
        var n = arr.length; if (!n) return NaN;
        var h = Math.floor(n / 2);
        return n % 2 ? conv(arr[h]) : (conv(arr[h - 1]) + conv(arr[h])) / 2;
      },
      stdev: function (a) {
        var arr = asArr(a[0]); var m = 0, s = 0, c = 0;
        for (var i = 0; i < arr.length; i++) { var v = conv(arr[i]); if (isFinite(v)) { m += v; c++; } }
        if (!c) return NaN; m /= c;
        for (var j = 0; j < arr.length; j++) { var w = conv(arr[j]); if (isFinite(w)) s += (w - m) * (w - m); }
        return Math.sqrt(s / c);
      },
      variance: function (a) {
        var arr = asArr(a[0]); var m = 0, s = 0, c = 0;
        for (var i = 0; i < arr.length; i++) { var v = conv(arr[i]); if (isFinite(v)) { m += v; c++; } }
        if (!c) return NaN; m /= c;
        for (var j = 0; j < arr.length; j++) { var w = conv(arr[j]); if (isFinite(w)) s += (w - m) * (w - m); }
        return s / c;
      },
      range: function (a) {
        var arr = asArr(a[0]); var mn = NaN, mx = NaN;
        for (var i = 0; i < arr.length; i++) { var v = conv(arr[i]); if (isFinite(v)) { if (isNaN(mn) || v < mn) mn = v; if (isNaN(mx) || v > mx) mx = v; } }
        return (isNaN(mn) || isNaN(mx)) ? NaN : mx - mn;
      },
      join: function (a) { return asArr(a[0]).map(function (x) { return String(conv(x)); }).join(a[1] != null ? String(a[1]) : ","); },
      reverse: function (a) { return asArr(a[0]).reverse(); },
      slice: function (a) {
        var arr = asArr(a[0]);
        var f = Math.round(conv(a[1])) || 0;
        var t = a[2] != null ? Math.round(conv(a[2])) : arr.length;
        return arr.slice(f, t);
      },
      concat: function (a) { return asArr(a[0]).concat(asArr(a[1])); },
      from: function (a) { return asArr(a[0]).slice(); },
      binary_search: function (a) {
        var arr = asArr(a[0]); var t = conv(a[1]); var lo = 0, hi = arr.length - 1;
        while (lo <= hi) { var mid = (lo + hi) >> 1; var mv = conv(arr[mid]); if (mv === t) return mid; if (mv < t) lo = mid + 1; else hi = mid - 1; }
        return -1;
      },
      remove_range: function (a) {
        var arr = asArr(a[0]);
        var f = Math.round(conv(a[1])) || 0;
        var t = a[2] != null ? Math.round(conv(a[2])) : arr.length;
        arr.splice(f, Math.max(0, t - f));
      }
    };
  }

  function makeLineNamespace(conv, backend) {
    function register(obj, node, kind) {
      if (!backend || !backend._pineSites) return;
      var lineNo = (node && node.line) || 0;
      var map = backend._pineSites[kind || "lines"];
      if (!map[lineNo]) map[lineNo] = [];
      var arr = map[lineNo];
      // 同根去重：同一源码行在同一根 bar（tick 反复重跑）只保留最新对象，
      // 否则实时 tick 会在最后一根堆积大量 line/label，把重放的历史对象挤出（500 上限）。
      var barIdx = (backend.ctx && backend.ctx.symbol && backend.ctx.symbol.index);
      var sbHost = backend.__pineHost || backend;
      var sameBarKey = (kind || "lines") + ":" + lineNo + ":" + barIdx;
      if (typeof barIdx === "number" && sbHost.__sameBarLast && sbHost.__sameBarLast[sameBarKey]) {
        var prev = sbHost.__sameBarLast[sameBarKey];
        if (prev && !prev._pineDeleted) {
          var pi = arr.indexOf(prev);
          if (pi > -1) arr.splice(pi, 1);
          var pall = backend._drawings && backend._drawings[kind || "lines"];
          if (pall) { var pj = pall.indexOf(prev); if (pj > -1) pall.splice(pj, 1); }
          prev._pineDeleted = true;
        }
      }
      sbHost.__sameBarLast = sbHost.__sameBarLast || {};
      sbHost.__sameBarLast[sameBarKey] = obj;
      arr.push(obj);
      obj._pineDeleted = false;
      obj.__siteArr = arr;
      // 真正删除：line.delete/label.delete 时从持久数组与 drawings 数组移除，
      // 防止 tick 同根反复"删旧建新"导致数组膨胀、evict 把重放的历史线挤出。
      obj._delete = function () {
        var i = arr.indexOf(obj);
        if (i > -1) arr.splice(i, 1);
        var all = backend._drawings && backend._drawings[kind || "lines"];
        if (all) { var j = all.indexOf(obj); if (j > -1) all.splice(j, 1); }
        obj._pineDeleted = true;
      };
      // 官方行为：对象一直保留，只有超过 max_lines_count/max_labels_count 时才删除最早的
      var all = backend._drawings && backend._drawings[kind || "lines"];
      if (all && arr.length > (backend.drawingLimit(kind || "lines") * 2)) {
        arr.splice(0, arr.length - backend.drawingLimit(kind || "lines"));
      }
    }
    function asObj(v) {
      if (v && typeof v.get === "function" && typeof v.set === "function" && !(v && v.__pineLine)) {
        try { return v.get(0); } catch (e) { return v; }
      }
      return v;
    }
    return {
      __pineNamespace: true,
      style_solid: LINE_STYLE.style_solid, style_dotted: LINE_STYLE.style_dotted, style_dashed: LINE_STYLE.style_dashed,
      new: function (args, named, node) {
        var p = pineParams(args, named, LINE_NEW_PARAMS);
        var obj = {
          __pineLine: true,
          x1: p.x1 !== undefined ? conv(p.x1) : NaN,
          y1: p.y1 !== undefined ? conv(p.y1) : NaN,
          x2: p.x2 !== undefined ? conv(p.x2) : NaN,
          y2: p.y2 !== undefined ? conv(p.y2) : NaN,
          xloc: p.xloc !== undefined ? p.xloc : "xloc.bar_index",
          color: p.color !== undefined ? p.color : "#2962ff",
          width: p.width !== undefined ? conv(p.width) : 1,
          style: p.style !== undefined ? p.style : LINE_STYLE.style_solid,
          extend: p.extend, _delete: function () {}
        };
        register(obj, node, "lines");
        backend && backend._drawings && backend._drawings.lines.push(obj);
        evictDrawings(backend, "lines");
        return obj;
      },
      set_x1: function (a) { if (a[0]) a[0].x1 = conv(a[1]); },
      set_y1: function (a) { if (a[0]) a[0].y1 = conv(a[1]); },
      set_x2: function (a) { if (a[0]) a[0].x2 = conv(a[1]); },
      set_y2: function (a) { if (a[0]) a[0].y2 = conv(a[1]); },
      set_xy1: function (a) { if (a[0]) { a[0].x1 = conv(a[1]); a[0].y1 = conv(a[2]); } },
      set_xy2: function (a) { if (a[0]) { a[0].x2 = conv(a[1]); a[0].y2 = conv(a[2]); } },
      set_x: function (a) { if (a[0]) { a[0].x1 = conv(a[1]); a[0].x2 = conv(a[1]); } },
      set_y: function (a) { if (a[0]) { a[0].y1 = conv(a[1]); a[0].y2 = conv(a[1]); } },
      set_xy: function (a) { if (a[0]) { a[0].x1 = a[0].x2 = conv(a[1]); a[0].y1 = a[0].y2 = conv(a[2]); } },
      set_color: function (a) { if (a[0]) a[0].color = a[1]; },
      set_width: function (a) { if (a[0]) a[0].width = conv(a[1]); },
      set_style: function (a) { if (a[0]) a[0].style = a[1]; },
      set_extend: function (a) { if (a[0]) a[0].extend = a[1]; },
      get_x1: function (a) { return a[0] ? conv(a[0].x1) : NaN; },
      get_y1: function (a) { return a[0] ? conv(a[0].y1) : NaN; },
      get_x2: function (a) { return a[0] ? conv(a[0].x2) : NaN; },
      get_y2: function (a) { return a[0] ? conv(a[0].y2) : NaN; },
      delete: function (a) { if (a[0]) { a[0]._pineDeleted = true; if (a[0]._delete) a[0]._delete(); } }
    };
  }

  function makeLabelNamespace(conv, backend) {
    function register(obj, node) {
      if (!backend || !backend._pineSites) return;
      var lineNo = (node && node.line) || 0;
      if (!backend._pineSites.labels[lineNo]) backend._pineSites.labels[lineNo] = [];
      var arr = backend._pineSites.labels[lineNo];
      // 同根去重（见 lines register 注释）
      var barIdx = (backend.ctx && backend.ctx.symbol && backend.ctx.symbol.index);
      var sbHost = backend.__pineHost || backend;
      var sameBarKey = "labels:" + lineNo + ":" + barIdx;
      if (typeof barIdx === "number" && sbHost.__sameBarLast && sbHost.__sameBarLast[sameBarKey]) {
        var prev = sbHost.__sameBarLast[sameBarKey];
        if (prev && !prev._pineDeleted) {
          var pi = arr.indexOf(prev);
          if (pi > -1) arr.splice(pi, 1);
          var pall = backend._drawings && backend._drawings.labels;
          if (pall) { var pj = pall.indexOf(prev); if (pj > -1) pall.splice(pj, 1); }
          prev._pineDeleted = true;
        }
      }
      sbHost.__sameBarLast = sbHost.__sameBarLast || {};
      sbHost.__sameBarLast[sameBarKey] = obj;
      arr.push(obj);
      obj._pineDeleted = false;
      obj.__siteArr = arr;
      // 真正删除：label.delete 时从持久数组与 drawings 数组移除，防止数组膨胀挤掉历史标签
      obj._delete = function () {
        var i = arr.indexOf(obj);
        if (i > -1) arr.splice(i, 1);
        var all = backend._drawings && backend._drawings.labels;
        if (all) { var j = all.indexOf(obj); if (j > -1) all.splice(j, 1); }
        obj._pineDeleted = true;
      };
    }
    function asObj(v) {
      if (v && typeof v.get === "function" && typeof v.set === "function" && !(v && v.__pineLabel)) {
        try { return v.get(0); } catch (e) { return v; }
      }
      return v;
    }
    return {
      __pineNamespace: true,
      style_none: "label.style_none", style_labelup: "label.style_labelup", style_labeldown: "label.style_labeldown",
      style_circle: "label.style_circle", style_triangleup: "label.style_triangleup", style_triangledown: "label.style_triangledown",
      style_flag: "label.style_flag", style_square: "label.style_square", style_diamond: "label.style_diamond",
      style_xcross: "label.style_xcross", style_cross: "label.style_cross", style_arrowup: "label.style_arrowup", style_arrowdown: "label.style_arrowdown",
      style_chevronup: "label.style_chevronup", style_chevrondown: "label.style_chevrondown",
      new: function (args, named, node) {
        if (typeof window !== "undefined" && window) window.__labelCalls = (window.__labelCalls || 0) + 1;
        var p = pineParams(args, named, LABEL_NEW_PARAMS);
        var obj = {
          __pineLabel: true,
          x: p.x !== undefined ? conv(p.x) : NaN,
          y: p.y !== undefined ? conv(p.y) : NaN,
          text: p.text !== undefined ? String(p.text) : "",
          xloc: p.xloc !== undefined ? p.xloc : "xloc.bar_index",
          yloc: p.yloc !== undefined ? p.yloc : "yloc.price",
          style: p.style !== undefined ? p.style : "label.style_labelup",
          color: p.color !== undefined ? p.color : "#2962ff",
          textcolor: p.textcolor !== undefined ? p.textcolor : "#ffffff",
          size: p.size !== undefined ? p.size : "size.normal",
          textalign: p.textalign,
          tooltip: p.tooltip !== undefined ? String(p.tooltip) : "",
          _delete: function () {}
        };
        register(obj, node);
        backend && backend._drawings && backend._drawings.labels.push(obj);
        evictDrawings(backend, "labels");
        return obj;
      },
      set_x: function (a) { if (a[0]) a[0].x = conv(a[1]); },
      set_y: function (a) { if (a[0]) a[0].y = conv(a[1]); },
      set_xy: function (a) { if (a[0]) { a[0].x = conv(a[1]); a[0].y = conv(a[2]); } },
      set_text: function (a) { if (a[0]) a[0].text = String(a[1] != null ? a[1] : ""); },
      set_color: function (a) { if (a[0]) a[0].color = a[1]; },
      set_textcolor: function (a) { if (a[0]) a[0].textcolor = a[1]; },
      set_style: function (a) { if (a[0]) a[0].style = a[1]; },
      set_size: function (a) { if (a[0]) a[0].size = a[1]; },
      set_tooltip: function (a) { if (a[0]) a[0].tooltip = String(a[1] != null ? a[1] : ""); },
      delete: function (a) { if (a[0]) { a[0]._pineDeleted = true; if (a[0]._delete) a[0]._delete(); } }
    };
  }

  function makeBoxNamespace(conv, backend) {
    function register(obj, node) {
      if (!backend || !backend._pineSites) return;
      var lineNo = (node && node.line) || 0;
      if (!backend._pineSites.boxes[lineNo]) backend._pineSites.boxes[lineNo] = [];
      var arr = backend._pineSites.boxes[lineNo];
      // 同根去重（见 lines register 注释）
      var barIdx = (backend.ctx && backend.ctx.symbol && backend.ctx.symbol.index);
      var sbHost = backend.__pineHost || backend;
      var sameBarKey = "boxes:" + lineNo + ":" + barIdx;
      if (typeof barIdx === "number" && sbHost.__sameBarLast && sbHost.__sameBarLast[sameBarKey]) {
        var prev = sbHost.__sameBarLast[sameBarKey];
        if (prev && !prev._pineDeleted) {
          var pi = arr.indexOf(prev);
          if (pi > -1) arr.splice(pi, 1);
          var pall = backend._drawings && backend._drawings.boxes;
          if (pall) { var pj = pall.indexOf(prev); if (pj > -1) pall.splice(pj, 1); }
          prev._pineDeleted = true;
        }
      }
      sbHost.__sameBarLast = sbHost.__sameBarLast || {};
      sbHost.__sameBarLast[sameBarKey] = obj;
      arr.push(obj);
      obj._pineDeleted = false;
      obj.__siteArr = arr;
      obj._delete = function () {
        var i = arr.indexOf(obj);
        if (i > -1) arr.splice(i, 1);
        var all = backend._drawings && backend._drawings.boxes;
        if (all) { var j = all.indexOf(obj); if (j > -1) all.splice(j, 1); }
        obj._pineDeleted = true;
      };
      backend && backend._drawings && backend._drawings.boxes.push(obj);
      evictDrawings(backend, "boxes");
    }
    function asObj(v) {
      if (v && typeof v.get === "function" && typeof v.set === "function" && !(v && v.__pineBox)) {
        try { return v.get(0); } catch (e) { return v; }
      }
      return v;
    }
    return {
      __pineNamespace: true,
      new: function (args, named, node) {
        var p = pineParams(args, named, BOX_NEW_PARAMS);
        var obj = {
          __pineBox: true,
          left: p.left !== undefined ? conv(p.left) : NaN,
          top: p.top !== undefined ? conv(p.top) : NaN,
          right: p.right !== undefined ? conv(p.right) : NaN,
          bottom: p.bottom !== undefined ? conv(p.bottom) : NaN,
          bgcolor: p.bgcolor,
          border_color: p.border_color,
          border_width: p.border_width !== undefined ? conv(p.border_width) : 1,
          extend: p.extend,
          _delete: function () {}
        };
        register(obj, node);
        return obj;
      },
      set_left: function (a) { if (a[0]) a[0].left = conv(a[1]); },
      set_top: function (a) { if (a[0]) a[0].top = conv(a[1]); },
      set_right: function (a) { if (a[0]) a[0].right = conv(a[1]); },
      set_bottom: function (a) { if (a[0]) a[0].bottom = conv(a[1]); },
      set_bgcolor: function (a) { if (a[0]) a[0].bgcolor = a[1]; },
      set_border_color: function (a) { if (a[0]) a[0].bordercolor = a[1]; },
      set_border_width: function (a) { if (a[0]) a[0].borderwidth = conv(a[1]); },
      delete: function (a) { if (a[0]) { a[0]._pineDeleted = true; if (a[0]._delete) a[0]._delete(); } }
    };
  }

  function makeStrNamespace(self) {
    var S = function (fn) {
      return function (args) { return fn.call(self, args || []); };
    };
    function sv(v) { return v == null ? "" : String(v); }
    return {
      __pineNamespace: true,
      tostring: S(function (a) { return self.tostring(a); }),
      format: S(function (a) { return self.tostring(a); }),
      contains: S(function (a) { return sv(a[0]).indexOf(sv(a[1])) >= 0; }),
      upper: S(function (a) { return sv(a[0]).toUpperCase(); }),
      lower: S(function (a) { return sv(a[0]).toLowerCase(); }),
      replace: S(function (a) { return sv(a[0]).split(sv(a[1])).join(sv(a[2])); }),
      substring: S(function (a) { var s = sv(a[0]); var f = Math.round(a[1]) || 0; var t = a[2] != null ? Math.round(a[2]) : s.length; return s.substring(f, t); }),
      split: S(function (a) { return sv(a[0]).split(sv(a[1])); }),
      tonumber: S(function (a) { var v = parseFloat(a[0]); return isFinite(v) ? v : NaN; }),
      strlen: S(function (a) { return sv(a[0]).length; }),
      trim: S(function (a) { return sv(a[0]).trim(); }),
      startswith: S(function (a) { return sv(a[0]).indexOf(sv(a[1])) === 0; }),
      endswith: S(function (a) { var s = sv(a[0]), t = sv(a[1]); return s.length >= t.length && s.slice(s.length - t.length) === t; }),
      pos: S(function (a) { return sv(a[0]).indexOf(sv(a[1])); }),
      char_code_at: S(function (a) { return sv(a[0]).charCodeAt(Math.round(a[1]) || 0); })
    };
  }

  function makeTimeframeNamespace(ctx, conv) {
    var symTf = (ctx && ctx.symbol && (ctx.symbol.period || ctx.symbol.timeframe)) || "";
    var tfObj = (ctx && ctx.timeframe) || {};
    var p = symTf || tfObj.period || "";
    var m = /^(\d+)([DWM])?$/.exec(p);
    var secs = NaN;
    if (m) {
      var n = parseInt(m[1], 10) || 1;
      secs = m[2] === "D" ? n * 86400 : m[2] === "W" ? n * 604800 : m[2] === "M" ? n * 2592000 : n * 60;
    }
    return {
      __pineNamespace: true,
      period: p,
      in_seconds: function () { return secs; },
      change: function () { return !!(tfObj.change && tfObj.change()); },
      isDWM: function () { return !!(tfObj.isDWM && tfObj.isDWM()); }
    };
  }

  function MetaCollector() {
    this._phase = "meta";
    this._title = "未命名指标";
    this._shortTitle = "";
    this._overlay = false;
    this._format = { type: "inherit" };
    this._version = 1;
    this._inputs = [];
    this._inputIndex = 0;
    this._plots = [];      // {id, type, title}
    this._styles = {};     // plotId -> {title, joinPoints, isHidden}
    this._plotIndex = 0;
    this._bands = [];      // {id, name}
    this._bandDefaults = [];
    this._bandIndex = 0;
    this._filledAreas = [];
    this._fillIndex = 0;
    this._defaults = { styles: {}, inputs: {} };
    this._strategy = null;
    this._warnings = [];
    this._init();
  }
  MetaCollector.prototype.getPhase = function () { return "meta"; };
  MetaCollector.prototype._newSeries = function () {
    // 需保留赋值值（数组/line/label 等对象值），否则编译期 var arr = array.new(...)
    // 后读回全是 NaN，array.push(arr, ...) 会因 arr 非数组而报错
    var v = NaN;
    return {
      get: function () { return v; },
      set: function (nv) { v = nv; },
      indexOf: function () { return NaN; },
      adopt: function () { return NaN; }
    };
  };
  MetaCollector.prototype._init = function () {
    var self = this;
    this.symbol = { time: NaN, open: NaN, high: NaN, low: NaN, close: NaN, volume: NaN, index: NaN, isLastBar: false, isBarUpdate: false, timezone: "UTC", period: "D", tickerid: "US.SPY" };
    this.barstate = { isLast: false, isconfirmed: false, isnew: false, isfirst: false, istimeout: false };
    this.color = buildColorObject();
    this.linestyle = LINE_STYLE;
    this.plotstyle = { line: "line" };
    var ph = function () { return self._newSeries(); };
    this.ta = {
      change: ph, correlation: ph, cum: ph, ema: ph, rma: ph, sma: ph, wma: ph,
      vwap: function () { return [self._newSeries(), self._newSeries(), self._newSeries()]; }
    };
    this.math = {
      max: function (e) { return (typeof e === "number") ? 0 : self._newSeries(); },
      min: function (e) { return (typeof e === "number") ? 0 : self._newSeries(); },
      negative: function (e) { return (typeof e === "number") ? 0 : self._newSeries(); }
    };
    this.input = {
      __pineNamespace: true,
      bool: function (args, named) { self._input({ type: "bool", defval: !!args[0], name: args[1] || "Bool", group: named.group, tooltip: named.tooltip }); return !!args[0]; },
      int: function (args, named) { self._input({ type: "integer", defval: args[0], name: args[1] || "Int", min: named.minval, max: named.maxval, step: named.step, group: named.group, tooltip: named.tooltip }); return args[0]; },
      float: function (args, named) { self._input({ type: "float", defval: args[0], name: args[1] || "Float", min: named.minval, max: named.maxval, step: named.step, group: named.group, tooltip: named.tooltip }); return args[0]; },
      string: function (args, named) { self._input({ type: "text", defval: args[0], name: args[1] || "String", options: named.options, group: named.group, tooltip: named.tooltip }); return args[0]; },
      source: function (args, named) { self._input({ type: "source", defval: args[0] || "close", name: args[1] || "Source", group: named.group, tooltip: named.tooltip }); return self._newSeries(); },
      symbol: function (args, named) { self._input({ type: "symbol", defval: args[0] || "", name: args[1] || "Symbol", group: named.group }); return args[0] || ""; },
      color: function (args, named) { self._input({ type: "color", defval: args[0] || "#2962ff", name: args[1] || "Color", group: named.group }); return args[0] || "#2962ff"; },
      timeframe: function (args, named) { self._input({ type: "timeframe", defval: args[0] || "D", name: args[1] || "Timeframe", group: named.group, tooltip: named.tooltip }); return args[0] || "D"; },
      session: function (args, named) { self._input({ type: "session", defval: args[0] || "", name: args[1] || "Session", group: named.group, tooltip: named.tooltip }); return args[0] || ""; }
    };
  };
  MetaCollector.prototype.series = function (v) { return this._newSeries(); };
  MetaCollector.prototype.new_var = function (v) { return this._newSeries(); };
  MetaCollector.prototype.open = function () { return this._newSeries(); };
  MetaCollector.prototype.high = function () { return this._newSeries(); };
  MetaCollector.prototype.low = function () { return this._newSeries(); };
  MetaCollector.prototype.close = function () { return this._newSeries(); };
  MetaCollector.prototype.volume = function () { return this._newSeries(); };
  MetaCollector.prototype.year = function () { return 0; };
  MetaCollector.prototype.month = function () { return 0; };
  MetaCollector.prototype.dayofmonth = function () { return 0; };
  MetaCollector.prototype.hour = function () { return 0; };
  MetaCollector.prototype.minute = function () { return 0; };
  MetaCollector.prototype.second = function () { return 0; };
  MetaCollector.prototype.weekday = function () { return 0; };
  MetaCollector.prototype.weekofyear = function () { return 0; };
  MetaCollector.prototype.na = function (v) {
    if (v === null || v === undefined) return true;
    if (typeof v === "number") return isNaN(v);
    if (v && typeof v.get === "function") return isNaN(v.get(0));
    return false;
  };

  MetaCollector.prototype._input = function (info) {
    var id = "in_" + this._inputIndex;
    this._inputIndex++;
    this._inputs.push(info);
    this._defaults.inputs[id] = info.defval;
    info.id = id;
  };
  MetaCollector.prototype.input = null; // 由 _init 以闭包形式创建

  MetaCollector.prototype.indicator = function (args, named) {
    if (named.title !== undefined) this._title = String(named.title);
    else if (args && args[0] !== undefined) this._title = String(args[0]);
    if (named.shorttitle !== undefined) this._shortTitle = String(named.shorttitle);
    if (named.overlay !== undefined) this._overlay = !!named.overlay;
    if (named.format !== undefined) this._format.type = String(named.format);
    if (named.precision !== undefined) this._format.precision = named.precision;
    if (named.version !== undefined) this._version = named.version;
    // 官方 max_lines_count / max_labels_count / max_boxes_count（默认 50，超出自动删除最早的）
    if (named.max_lines_count !== undefined) this._maxLines = Number(named.max_lines_count) || 50;
    if (named.max_labels_count !== undefined) this._maxLabels = Number(named.max_labels_count) || 50;
    if (named.max_boxes_count !== undefined) this._maxBoxes = Number(named.max_boxes_count) || 50;
  };
  MetaCollector.prototype.strategyDecl = function (args, named) {
    this._strategy = {
      title: named.title !== undefined ? String(named.title) : (args && args[0] !== undefined ? String(args[0]) : "策略"),
      shortTitle: named.shorttitle !== undefined ? String(named.shorttitle) : "",
      overlay: named.overlay !== undefined ? !!named.overlay : true,
      initialCapital: named.initial_capital !== undefined ? named.initial_capital : 10000,
      defaultQtyType: named.default_qty_type !== undefined ? String(named.default_qty_type) : "strategy.fixed",
      defaultQtyValue: named.default_qty_value !== undefined ? named.default_qty_value : 1,
      pyramiding: named.pyramiding !== undefined ? named.pyramiding : 0,
      commissionType: named.commission_type !== undefined ? String(named.commission_type) : "strategy.commission.percent",
      commissionValue: named.commission_value !== undefined ? named.commission_value : 0,
      processOrdersOnClose: named.process_orders_on_close !== undefined ? !!named.process_orders_on_close : false
    };
    this._title = this._strategy.title;
    this._shortTitle = this._strategy.shortTitle || this._strategy.title;
    this._overlay = this._strategy.overlay;
  };

  MetaCollector.prototype.plot = function (args, named) {
    var p = pineParams(args, named, PLOT_PARAMS);
    var series = p.series !== undefined ? p.series : args[0];
    var styleKey = p.style !== undefined ? String(p.style) : "plot.style_line";
    var plottype = PLOT_STYLE_MAP[styleKey] || "line";
    var id = "plot_" + this._plotIndex;
    this._plotIndex++;
    var title = p.title !== undefined ? String(p.title) : "Plot";
    this._plots.push({ id: id, type: plottype, title: title });
    this._styles[id] = { title: title, joinPoints: plottype === "line", isHidden: false };
    var color = p.color !== undefined ? String(p.color) : "#0496FF";
    var display = p.display !== undefined ? DISPLAY_MAP[String(p.display)] || "all" : "all";
    // 记录调用点：运行时按同一站点写回该 plot 的取值
    this._defaults.styles[id] = {
      color: color,
      linestyle: 0,
      linewidth: p.linewidth !== undefined ? p.linewidth : 1,
      plottype: PLOTTYPE_CODE[plottype] !== undefined ? PLOTTYPE_CODE[plottype] : 0,
      trackPrice: false,
      transparency: 0,
      visible: display !== "none",
      display: display
    };
    return { id: id, title: title, series: series };
  };
  MetaCollector.prototype.hline = function (args, named) {
    var p = pineParams(args, named, HLINE_PARAMS);
    var id = "hline_" + this._bandIndex;
    this._bandIndex++;
    this._bands.push({ id: id, name: p.title !== undefined ? String(p.title) : "Level", isHidden: false });
    this._bandDefaults.push({
      color: p.color !== undefined ? String(p.color) : "#787B86",
      linestyle: p.linestyle !== undefined ? p.linestyle : LINE_STYLE.style_dashed,
      linewidth: p.linewidth !== undefined ? p.linewidth : 1,
      value: p.price !== undefined ? p.price : args[0],
      visible: p.display !== "display.none",
      name: ""
    });
    return { id: id, title: p.title !== undefined ? String(p.title) : "Level" };
  };
  MetaCollector.prototype.fill = function (args, named) {
    var a = args[0], b = args[1];
    var type = (a && String(a.id || "").indexOf("plot") === 0 && b && String(b.id || "").indexOf("plot") === 0) ? "plot_plot" : "hline_hline";
    var id = "fill_" + this._fillIndex;
    this._fillIndex++;
    this._filledAreas.push({
      id: id, objAId: a ? a.id : "", objBId: b ? b.id : "", type: type,
      title: named.title !== undefined ? String(named.title) : (type === "plot_plot" ? "Plots Background" : "Hlines Background"),
      isHidden: false
    });
    if (!this._defaults.filledAreasStyle) this._defaults.filledAreasStyle = {};
    this._defaults.filledAreasStyle[id] = {
      color: named.color !== undefined ? String(named.color) : "#0496FF",
      transparency: 80,
      visible: true
    };
    return { id: id };
  };
  MetaCollector.prototype.runtime = { error: function (msg) { throw PineError(String(msg)); } };
  MetaCollector.prototype.request = {
    security: function (args) { return args && args.length > 2 ? args[2] : this._newSeries(); },
    financial: function (args) { return args && args.length > 2 ? args[2] : this._newSeries(); }
  };
  MetaCollector.prototype.ticker = { modify: function () { return ""; } };
  MetaCollector.prototype.timeframe = { change: function () { return false; }, isDWM: function () { return false; } };
  MetaCollector.prototype.getStudyName = function () { return this._title; };
  MetaCollector.prototype.getStudyMetainfo = function () {
    // 注：混搭库的图例渲染依赖 plots/styles 的完整结构与 display 属性；
    // 过滤掉 pine 图形通道会导致图例指标行整行不渲染（比 ∅ 更糟），故保留全部通道。
    // 图形本体（线/标签）由前端 SVG 叠加层 __pineSites 渲染，与官网一致。
    var m = {
      _metainfoVersion: 53,
      description: this._title,
      shortDescription: this._shortTitle || this._title,
      is_price_study: !!this._overlay,
      isTVScript: false,
      is_hidden_study: false,
      inputs: this._inputs,
      plots: this._plots,
      styles: this._styles,
      bands: this._bands,
      filledAreas: this._filledAreas,
      defaults: this._defaults,
      __pineSiteMap: this._pineSiteMap || null,
      id: this._title + "@tv-basicstudies-" + this._version,
      scriptIdPart: "",
      name: this._title,
      format: this._format,
      palettes: {}
    };
    if (this._bandDefaults.length) {
      m.defaults.bands = this._bandDefaults;
    }
    return m;
  };
  MetaCollector.prototype.getWarnings = function () { return this._warnings; };
  MetaCollector.prototype.warn = function (msg) { this._warnings.push(msg); };

  // ================================================================ 运行时上下文（对应库内 IS 类）

  function RuntimeCtx(ctx, inputCallback, std) {
    var self0 = this;
    this._ctx = ctx;
    this._sym = (ctx && ctx.symbol) || {};
    if (Array.isArray(inputCallback)) {
      var _arr = inputCallback;
      inputCallback = function (idx) { return _arr[idx]; };
    }
    this._inputCallback = inputCallback || function () { return NaN; };
    this._stdLib = std || (typeof window !== "undefined" ? window.__pineStd : null) || {};
    this._inputIndex = 0;
    this._plotValues = {};   // title -> value
    this._plotOrder = [];
    this._plotIds = {};      // title -> id
    this._phase = "runtime";
    this._metaPlots = [];
    this._pool = null;       // 由 StudyBackend 注入的站点变量池
    this.color = buildColorObject();
    this.linestyle = LINE_STYLE;
    this.plotstyle = { line: "line" };
    this.symbol = this._sym;
    this.barstate = {
      isLast: !!(ctx && ctx.symbol && ctx.symbol.isLastBar),
      isconfirmed: !(ctx && ctx.symbol && ctx.symbol.isLastBar && ctx.symbol.isBarUpdate),
      isnew: true,
      isfirst: !!(ctx && ctx.symbol && ctx.symbol.index === 0),
      istimeout: false
    };
    // OHLCV 历史：仅保留给前端 SVG 叠加层（window.__pineOHLCV）用，
    // 指标自身的序列一律由站点变量池提供（引擎持久 series，带正确 [n] 语义）
    if (ctx && !ctx.__pineOHLCV) {
      ctx.__pineOHLCV = { close: [], open: [], high: [], low: [], volume: [], time: [] };
    }
    var _ohlc = ctx ? ctx.__pineOHLCV : null;
    var _si = (ctx && ctx.symbol && typeof ctx.symbol.index === "number") ? ctx.symbol.index : (_ohlc ? _ohlc.close.length : 0);
    var _curC = NaN, _curO = NaN, _curH = NaN, _curL = NaN, _curV = NaN, _curT = NaN;
    try { _curC = this._stdLib.close ? this._stdLib.close(ctx) : NaN; } catch (e) {}
    try { _curO = this._stdLib.open ? this._stdLib.open(ctx) : NaN; } catch (e) {}
    try { _curH = this._stdLib.high ? this._stdLib.high(ctx) : NaN; } catch (e) {}
    try { _curL = this._stdLib.low ? this._stdLib.low(ctx) : NaN; } catch (e) {}
    try { _curV = this._stdLib.volume ? this._stdLib.volume(ctx) : NaN; } catch (e) {}
    try { _curT = barTimeOf(ctx, this._stdLib); } catch (e) {}
    if (_ohlc && (_ohlc.close[_si] === undefined || isNaN(_ohlc.close[_si]))) {
      _ohlc.close.push(_curC); _ohlc.open.push(_curO); _ohlc.high.push(_curH);
      _ohlc.low.push(_curL); _ohlc.volume.push(_curV); _ohlc.time.push(_curT);
    }
    function _mkHistSeries(arr) {
      var s = {
        _arr: arr,
        get: function (n) {
          var idx = arr.length - 1 + (n || 0);
          return (idx >= 0 && idx < arr.length) ? arr[idx] : NaN;
        },
        set: function () {},
        indexOf: function () { return NaN; },
        adopt: function () { return NaN; }
      };
      return s;
    }
    this._closeS = _ohlc ? _mkHistSeries(_ohlc.close) : { get: function () { return _curC; } };
    this._openS = _ohlc ? _mkHistSeries(_ohlc.open) : { get: function () { return _curO; } };
    this._highS = _ohlc ? _mkHistSeries(_ohlc.high) : { get: function () { return _curH; } };
    this._lowS = _ohlc ? _mkHistSeries(_ohlc.low) : { get: function () { return _curL; } };
    this._volumeS = _ohlc ? _mkHistSeries(_ohlc.volume) : { get: function () { return _curV; } };
    this.input = {
      __pineNamespace: true,
      bool: function () { return !!self0._inputCallback(self0._inputIndex++); },
      int: function () { return toFixedNum(self0._inputCallback(self0._inputIndex++)); },
      float: function () { return toFixedNum(self0._inputCallback(self0._inputIndex++)); },
      string: function () { return String(self0._inputCallback(self0._inputIndex++)); },
      source: function () {
        var idx = self0._inputIndex++;
        var src = self0._inputCallback(idx);
        var fn = self0._stdLib[src];
        if (typeof fn === "function") {
          var v = fn(self0._ctx);
          return self0.siteSeries("input:src:" + idx, v);
        }
        return self0.siteSeries("input:src:" + idx, toFixedNum(src));
      },
      symbol: function () { return String(self0._inputCallback(self0._inputIndex++)); },
      color: function () { return String(self0._inputCallback(self0._inputIndex++)); },
      timeframe: function () { return String(self0._inputCallback(self0._inputIndex++)); },
      session: function () { return String(self0._inputCallback(self0._inputIndex++)); }
    };
    // ta/math 命名空间由 StudyBackend 统一实现（直接对齐库内 Std），这里只保留占位
    this.ta = null;
    this.math = null;
  }
  RuntimeCtx.prototype.getPhase = function () { return "runtime"; };
  // 站点变量池注入（StudyBackend 构造时调用）
  RuntimeCtx.prototype.setPool = function (pool) {
    this._pool = pool;
    if (pool && !this.__poolBound) {
      var self = this;
      this.__poolBound = true;
    }
  };
  RuntimeCtx.prototype.siteSeries = function (key, value) {
    if (!this._pool) return this._ctx.new_var(value);
    var v = this._pool.var(key);
    v.set(value);
    return v;
  };
  RuntimeCtx.prototype.setMetaPlots = function (plots) {
    this._metaPlots = plots || [];
    var self = this;
    this._metaPlots.forEach(function (p, i) {
      self._plotIds[p.title] = p.id;
    });
  };
  RuntimeCtx.prototype.series = function (v) { return this.siteSeries("rt:anon", v); };
  RuntimeCtx.prototype.new_var = function (v) { return this.siteSeries("rt:anon", v); };
  RuntimeCtx.prototype.open = function () { return this._openS; };
  RuntimeCtx.prototype.high = function () { return this._highS; };
  RuntimeCtx.prototype.low = function () { return this._lowS; };
  RuntimeCtx.prototype.close = function () { return this._closeS; };
  RuntimeCtx.prototype.volume = function () { return this._volumeS; };
  RuntimeCtx.prototype.year = function () { return utcTimePart(barTimeOf(this._ctx, this._stdLib), "year"); };
  RuntimeCtx.prototype.month = function () { return utcTimePart(barTimeOf(this._ctx, this._stdLib), "month"); };
  RuntimeCtx.prototype.dayofmonth = function () { return utcTimePart(barTimeOf(this._ctx, this._stdLib), "dayofmonth"); };
  RuntimeCtx.prototype.hour = function () { return utcTimePart(barTimeOf(this._ctx, this._stdLib), "hour"); };
  RuntimeCtx.prototype.minute = function () { return utcTimePart(barTimeOf(this._ctx, this._stdLib), "minute"); };
  RuntimeCtx.prototype.second = function () { return utcTimePart(barTimeOf(this._ctx, this._stdLib), "second"); };
  RuntimeCtx.prototype.weekday = function () { return utcTimePart(barTimeOf(this._ctx, this._stdLib), "dayofweek"); };
  RuntimeCtx.prototype.weekofyear = function () { return utcTimePart(barTimeOf(this._ctx, this._stdLib), "weekofyear"); };
  RuntimeCtx.prototype._std = function () { return this._stdLib; };
  RuntimeCtx.prototype.na = function (v) { return isNaVal(v); };
  RuntimeCtx.prototype.indicator = function () {};
  RuntimeCtx.prototype.strategyDecl = function () {};
  // 官方 plot(series, title, color, ...)：位置参数第 2 位就是 title
  RuntimeCtx.prototype.plot = function (args, named) {
    var p = pineParams(args, named, PLOT_PARAMS);
    var v = p.series !== undefined ? p.series : args[0];
    var num = (v && typeof v.get === "function") ? toFixedNum(v.get(0)) : toFixedNum(v);
    var title = p.title !== undefined ? String(p.title) : "Plot";
    if (this._plotValues[title] === undefined) this._plotOrder.push(title);
    this._plotValues[title] = num;
    // 全量 plot 序列：宿主每根 bar 调一次 main，按 bar index 记录，
    // 供前端 SVG 叠加层画折线（对齐官方 plot() 线的连续曲线）。
    // 同时截断旧残留：数组只保留到当前 bar，避免 compile 旧数据与行情更新后长度错位
    try {
      if (typeof window !== "undefined" && window) {
        var ps = window.__pinePlotSeries || (window.__pinePlotSeries = {});
        var arr = ps[title] || (ps[title] = []);
        var bi = (this._ctx && this._ctx.symbol && typeof this._ctx.symbol.index === "number") ? this._ctx.symbol.index : arr.length;
        if (bi >= arr.length) { while (arr.length <= bi) arr.push(NaN); }
        arr[bi] = num;
        if (arr.length > bi + 1) arr.length = bi + 1;
      }
    } catch (e) {}
    return { id: this._plotIds[title] || "" };
  };
  RuntimeCtx.prototype.hline = function (args, named) {
    var p = pineParams(args, named, HLINE_PARAMS);
    var title = p.title !== undefined ? String(p.title) : "Level";
    var price = p.price !== undefined ? p.price : args[0];
    this._plotValues[title] = (price && typeof price.get === "function") ? toFixedNum(price.get(0)) : toFixedNum(price);
    return { id: this._plotIds[title] || "" };
  };
  RuntimeCtx.prototype.fill = function () {};
  RuntimeCtx.prototype.bgcolor = function () { return null; };
  RuntimeCtx.prototype.barcolor = function () { return null; };
  RuntimeCtx.prototype.shapePlot = function () { return null; };
  RuntimeCtx.prototype.getReturnValues = function () {
    var self = this;
    return this._metaPlots.map(function (p) {
      var v = self._plotValues[p.title];
      if (v === undefined && p.id !== undefined) v = self._plotValues[p.id];
      return { value: v === undefined ? NaN : v, offset: 0 };
    });
  };
  RuntimeCtx.prototype.getPlotValues = function () { return this._plotValues; };
  RuntimeCtx.prototype.runtime = { error: function (msg) { throw PineError(String(msg)); } };
  RuntimeCtx.prototype.request = {
    security: function (args) { return args && args.length > 2 ? args[2] : NaN; },
    financial: function (args) { return args && args.length > 2 ? args[2] : NaN; }
  };
  RuntimeCtx.prototype.ticker = { modify: function () { return ""; } };
  RuntimeCtx.prototype.timeframe = { change: function () { return false; }, isDWM: function () { return false; } };
  RuntimeCtx.prototype.setMinimumAdditionalDepth = function (d) { try { this._ctx.setMinimumAdditionalDepth(d); } catch (e) {} };

  // ================================================================ 解释器

  function isInputCall(node) {
    return node && node.type === "Call" && node.callee && node.callee.type === "Member" &&
      node.callee.obj && node.callee.obj.type === "Ident" && node.callee.obj.name === "input";
  }
  function isDeclCall(node) {
    return node && node.type === "Call" && node.callee && node.callee.type === "Ident" &&
      (node.callee.name === "indicator" || node.callee.name === "strategy");
  }

  function collectDecls(stmts, out) {
    for (var i = 0; i < stmts.length; i++) {
      var s = stmts[i];
      if (s.type === "VarDecl") {
        if (!isInputCall(s.init) && !isDeclCall(s.init)) out.push(s);
      } else if (s.type === "TupleDecl") {
        out.push(s);
      } else if (s.type === "IfStmt") {
        for (var j = 0; j < s.branches.length; j++) collectDecls(s.branches[j].block, out);
      } else if (s.type === "ForStmt" && s.body) {
        collectDecls(s.body, out);
      }
    }
  }

  // 预扫描 AST：哪些变量被历史索引运算符 [n] 引用过。
  // 这类变量必须保持 series（否则 inUSSession[1] 会报「索引操作只适用于系列」），
  // 只有从未被索引的变量才允许走标量优化（颜色/字符串/布尔常量）。
  function collectIndexedNames(ast) {
    var set = {};
    (function walk(n) {
      if (!n || typeof n !== "object") return;
      if (n.type === "Index" && n.base && n.base.type === "Ident") set[n.base.name] = true;
      for (var k in n) {
        var v = n[k];
        if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) walk(v[i]); }
        else walk(v);
      }
    })(ast);
    return set;
  }

  function Interpreter(backend, ast) {
    this.backend = backend;
    this.ast = ast;
    this._indexed = ast ? collectIndexedNames(ast) : {};
    this.env = null;
    this.currentLine = 0;   // 正在求值节点的行号，用于运行时错误定位
    this.currentCol = 0;
  }
  Interpreter.prototype.tagError = function (e, node) {
    if (e && typeof e === "object") {
      if (e.line > 0 || e.col > 0) return e;
      if (!e.line) e.line = (node && node.line) || this.currentLine || 0;
      if (!e.col) e.col = (node && node.col) || this.currentCol || 0;
      return e;
    }
    var err = new Error(String(e));
    err.line = (node && node.line) || this.currentLine || 0;
    err.col = (node && node.col) || this.currentCol || 0;
    return err;
  };
  Interpreter.prototype.isSeriesVal = function (v) {
    if (v === null || v === undefined) return false;
    if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") return false;
    if (this.backend.isArray) return Array.isArray(v);
    return typeof v.get === "function";
  };
  Interpreter.prototype.toNum = function (v) {
    if (v === null || v === undefined) return NaN;
    if (isNum(v)) return v;
    if (isBool(v)) return v ? 1 : 0;
    if (isStr(v)) return NaN;
    if (this.isSeriesVal(v)) return this.backend.seriesGet(v, 0);
    // Pine 对象类型（数组/line/label/box/table）按原值放行，不做数值转换
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      if (v.__pineLine || v.__pineLabel || v.__pineBox || v.__pineTable) return v;
    }
    return NaN;
  };
  Interpreter.prototype.toBool = function (v) {
    var n = this.toNum(v);
    return !isNaN(n) && n !== 0;
  };
  Interpreter.prototype.valuesEqual = function (a, b) {
    if (a === b) return true;
    var an = this.toNum(a), bn = this.toNum(b);
    if (!isNaN(an) && !isNaN(bn)) return an === bn;
    var as = (a == null) ? "" : String(a);
    var bs = (b == null) ? "" : String(b);
    return as === bs;
  };
  Interpreter.prototype.runBar = function (i) {
    var backend = this.backend;
    var env;
    // 说明：引擎按“本根 K 线第 N 次 new_var”复用同一个持久 series（ctx.prepare 每根 K 线把序号清零），
    // 因此每根 K 线都必须以完全相同的顺序重新分配脚本变量槽位。
    // var 的跨 bar 记忆由引擎的 Var.prepare（把上一根的值带入新 bar）提供，不依赖解释器 env。
    if (false) {
      /* 旧的跨 bar 复用 env 分支：会打乱 new_var 序号池，已废弃 */
    } else if (backend.isArray && this.env && this.env.__persistent) {
      env = this.env;
      env.i = i;
      var names = env.declaredNames;
      for (var ri = 0; ri < names.length; ri++) {
        var old = env.slots[names[ri]];
        if (old) old.assigned = false;
      }
    } else {
      env = { i: i, backend: backend, slots: {}, scalars: {}, functions: {}, declaredNames: [], order: [] };
      if (backend.isArray) env.__persistent = true;
    }
    this.env = env;
    backend.env = env;
    // 内建序列（close/open/high/low/volume/time/bar_index…）先按固定顺序占位，
    // 保证任何控制流下它们的 new_var 序号都不变（否则后续指标状态会错位）
    if (backend.prepareBar) backend.prepareBar();
    var decls = [];
    collectDecls(this.ast.statements, decls);
    for (var d = 0; d < decls.length; d++) {
      var decl = decls[d];
      if (decl.type === "TupleDecl") {
        for (var k = 0; k < decl.names.length; k++) {
          if (env.slots[decl.names[k]]) continue;
          env.slots[decl.names[k]] = {
            container: backend.isArray ? new Array(backend.n) : backend.declSeries(decl),
            isVar: false, assigned: false, kind: "num"
          };
          env.declaredNames.push(decl.names[k]);
          env.order.push(decl.names[k]);
        }
        continue;
      }
      if (env.slots[decl.name]) { env.slots[decl.name].assigned = false; continue; }
      env.slots[decl.name] = {
        container: backend.isArray ? new Array(backend.n) : backend.declSeries(decl),
        isVar: decl.isVar, assigned: false, kind: "num"
      };
      env.declaredNames.push(decl.name);
      env.order.push(decl.name);
    }
    this.env = env;
    try {
      this.execStatements(this.ast.statements);
    } catch (e) {
      throw this.tagError(e, null);
    }
    // 数组模式：var 变量本根未赋值则沿用上一根
    if (backend.isArray) {
      for (var j = 0; j < env.declaredNames.length; j++) {
        var slot = env.slots[env.declaredNames[j]];
        if (slot && slot.isVar && !slot.assigned && slot.kind === "num") {
          slot.container[i] = i > 0 ? slot.container[i - 1] : NaN;
        }
      }
    }
    return env;
  };
  Interpreter.prototype.setSlot = function (slot, val) {
    if (this.backend.isArray) slot.container[this.env.i] = val;
    else slot.container.set(val);
  };
  Interpreter.prototype.getSlot = function (slot, n) {
    return this.backend.seriesGet(slot.container, n);
  };
  Interpreter.prototype.execStatements = function (stmts) {
    for (var i = 0; i < stmts.length; i++) this.execStatement(stmts[i]);
  };
  Interpreter.prototype.execStatement = function (s) {
    if (s && s.line) this.currentLine = s.line;
    if (s && s.col) this.currentCol = s.col;
    try {
      return this.execStatementInner(s);
    } catch (e) {
      throw this.tagError(e, s);
    }
  };
  Interpreter.prototype.execStatementInner = function (s) {
    switch (s.type) {
      case "VarDecl": return this.execVarDecl(s);
      case "TupleDecl": return this.execTupleDecl(s);
      case "Assign": return this.execAssign(s);
      case "FnDecl":
        this.env.functions[s.name] = s;
        return;
      case "IfStmt": {
        for (var j = 0; j < s.branches.length; j++) {
          var br = s.branches[j];
          if (!br.cond || this.toBool(this.evalExpr(br.cond))) {
            this.execStatements(br.block);
            return;
          }
        }
        return;
      }
      case "ForStmt":
        this.execFor(s);
        return;
      case "ExprStmt":
        this.evalExpr(s.expr);
        return;
      default:
        return;
    }
  };
  Interpreter.prototype.execFor = function (s) {
    var start = this.toNum(this.evalExpr(s.start));
    var end = this.toNum(this.evalExpr(s.end));
    var step = s.step ? this.toNum(this.evalExpr(s.step)) : (start <= end ? 1 : -1);
    if (isNaN(start) || isNaN(end) || !step || !s.body) return;
    var prev = this.env.scalars[s.varName];
    var hadPrev = Object.prototype.hasOwnProperty.call(this.env.scalars, s.varName);
    for (var v = start; step > 0 ? v <= end : v >= end; v += step) {
      this.env.scalars[s.varName] = v;
      this.execStatements(s.body);
    }
    if (hadPrev) this.env.scalars[s.varName] = prev;
    else delete this.env.scalars[s.varName];
  };
  Interpreter.prototype.execVarDecl = function (s) {
    var rhs = this.evalExpr(s.init);
    if (isInputCall(s.init)) {
      // input.source 直接持有系列；其余 input 为标量
      if (this.isSeriesVal(rhs)) {
        this.env.slots[s.name] = { container: rhs, isVar: false, assigned: true, kind: "series" };
        if (this.env.declaredNames.indexOf(s.name) < 0) this.env.declaredNames.push(s.name);
      } else {
        this.env.scalars[s.name] = rhs;
        if (this.env.slots[s.name]) delete this.env.slots[s.name];
      }
      return;
    }
    if (isDeclCall(s.init)) return; // indicator()/strategy() 声明无需赋值
    var slot = this.env.slots[s.name];
    if (!slot) {
      // 动态声明（例如函数体内的局部变量；按调用点取持久变量）
      slot = {
        container: this.backend.isArray ? new Array(this.backend.n) : this.backend.declSeries(s),
        isVar: s.isVar, assigned: false, kind: "num"
      };
      this.env.slots[s.name] = slot;
      this.env.declaredNames.push(s.name);
    }
    if (s.isVar) {
      var first = this.backend.isArray ? this.env.i === 0 : this.backend.seriesNa(slot.container);
      if (first) {
        this.setSlot(slot, this.toNum(rhs));
        slot.assigned = true;
      }
    } else if (!this.isSeriesVal(rhs) && !this._indexed[s.name] && (typeof rhs === "string" || typeof rhs === "boolean" || (typeof rhs === "number" && isFinite(rhs)))) {
      // 标量（数字/字符串/颜色/布尔，且从未被 [n] 索引）：直接存标量，避免 toNum 把颜色/字符串转成 NaN 序列
      this.env.scalars[s.name] = rhs;
      if (this.env.slots[s.name]) delete this.env.slots[s.name];
    } else {
      this.setSlot(slot, this.toNum(rhs));
      slot.assigned = true;
    }
  };
  Interpreter.prototype.execTupleDecl = function (s) {
    var rhs = this.evalExpr(s.init);
    var arr = (Array.isArray(rhs) || this.isSeriesVal(rhs)) && this.backend.tupleValues ? this.backend.tupleValues(rhs) : null;
    if (!arr) throw PineError("元组赋值右侧必须是返回多个值的函数（如 ta.macd）", s.line);
    for (var i = 0; i < s.names.length; i++) {
      var slot = this.env.slots[s.names[i]];
      if (!slot) {
        slot = { container: this.backend.isArray ? new Array(this.backend.n) : this.backend.declSeries(s), isVar: false, assigned: false, kind: "num" };
        this.env.slots[s.names[i]] = slot;
        this.env.declaredNames.push(s.names[i]);
      }
      var v = arr[i];
      if (v !== undefined) this.setSlot(slot, this.toNum(v));
      slot.assigned = true;
    }
  };
  Interpreter.prototype.execAssign = function (s) {
    var v = this.evalExpr(s.expr);
    // 沿作用域链查找（函数体内对全局 var / 全局标量赋值是官方允许的写法）
    var scope = this.env, slot = null, hasScalar = false;
    while (scope) {
      if (scope.slots[s.name]) { slot = scope.slots[s.name]; break; }
      if (scope.scalars[s.name] !== undefined) { hasScalar = true; break; }
      scope = scope.outer;
    }
    if (slot && slot.kind === "num") {
      var container = slot.container;
      if (this.backend.isArray) container[this.env.i] = this.toNum(v);
      else container.set(this.toNum(v));
      slot.assigned = true;
      return;
    }
    if (hasScalar || slot) {
      scope.scalars[s.name] = v;
      return;
    }
    throw PineError("未声明的变量 '" + s.name + "'", s.line);
  };
  Interpreter.prototype.evalExpr = function (node) {
    if (node && node.line) this.currentLine = node.line;
    if (node && node.col) this.currentCol = node.col;
    try {
      return this.evalExprInner(node);
    } catch (e) {
      throw this.tagError(e, node);
    }
  };
  Interpreter.prototype.evalExprInner = function (node) {
    switch (node.type) {
      case "Literal": return node.value;
      case "ArrayLit": {
        var arr = [];
        for (var ai = 0; ai < node.elements.length; ai++) arr.push(this.evalExpr(node.elements[ai]));
        return arr;
      }
      case "Ident": return this.lookupIdent(node);
      case "Member": return this.evalMember(node);
      case "Index": {
        var base = this.evalExpr(node.base);
        var idx = this.toNum(this.evalExpr(node.index));
        if (this.isSeriesVal(base)) return this.backend.seriesGet(base, idx || 0);
        // na[1] / 变量尚未初始化为序列：官方返回 na
        if (base === null || base === undefined || isNaN(base) || isNaSentinel(base)) return NaN;
        throw PineError("索引操作只适用于系列（series）", node.line);
      }
      case "Call": return this.evalCall(node);
      case "Unary":
        if (node.op === "-") return -this.toNum(this.evalExpr(node.operand));
        if (node.op === "not") return !this.toBool(this.evalExpr(node.operand));
        return NaN;
      case "Binary": return this.evalBinary(node);
      case "Logical": {
        var l = this.toBool(this.evalExpr(node.left));
        var r = this.toBool(this.evalExpr(node.right));
        return node.op === "and" ? (l && r) : (l || r);
      }
      case "Ternary":
        return this.toBool(this.evalExpr(node.cond)) ? this.evalExpr(node.then) : this.evalExpr(node.else);
      case "SwitchExpr": {
        // Pine v5 switch 表达式：值与各分支比较（数值/字符串/枚举），命中即返回，否则走默认分支
        var sv = node.subject ? this.evalExpr(node.subject) : true;
        for (var bi = 0; bi < node.branches.length; bi++) {
          var bv = this.evalExpr(node.branches[bi].value);
          if (this.valuesEqual(sv, bv)) return this.evalExpr(node.branches[bi].result);
        }
        return node.default ? this.evalExpr(node.default) : NaN;
      }
      default:
        throw PineError("未知表达式节点 " + node.type, node.line);
    }
  };
  Interpreter.prototype.isObjectVal = function (v) {
    return v !== null && v !== undefined && typeof v === "object" && typeof v.get !== "function" && !(v instanceof Array);
  };
  Interpreter.prototype.isStringLike = function (v) {
    if (typeof v === "string") return true;
    if (v && typeof v.get === "function") {
      try { return typeof v.get(0) === "string"; } catch (e) { return false; }
    }
    return false;
  };
  Interpreter.prototype.strOf = function (v) {
    if (typeof v === "string") return v;
    if (v && typeof v.get === "function") {
      try {
        var g = v.get(0);
        if (g === null || g === undefined) return "";
        if (g === true) return "true";
        if (g === false) return "false";
        return String(g);
      } catch (e) { return ""; }
    }
    if (v === null || v === undefined) return "";
    return String(v);
  };
  Interpreter.prototype.evalBinary = function (node) {
    var l = this.evalExpr(node.left), r = this.evalExpr(node.right);
    var ln = this.toNum(l), rn = this.toNum(r);
    switch (node.op) {
      case "+": {
        // Pine 的 + 同时支持字符串拼接（如 "T:" + str.tostring(count)）；
        // 官方语义：只要任一操作数是字符串（或 series 当前值为字符串）就做拼接。
        var lStr = this.isStringLike(l), rStr = this.isStringLike(r);
        if (lStr || rStr) return this.strOf(l) + this.strOf(r);
        return ln + rn;
      }
      case "-": return ln - rn;
      case "*": return ln * rn;
      case "/": return ln / rn;
      case "%": return ln % rn;
      case "==": {
        if (isNaSentinel(l)) return isNaVal(r);
        if (isNaSentinel(r)) return isNaVal(l);
        if (this.isObjectVal(l) || this.isObjectVal(r)) return l === r;
        return ln === rn;
      }
      case "!=": {
        if (isNaSentinel(l)) return !isNaVal(r);
        if (isNaSentinel(r)) return !isNaVal(l);
        if (this.isObjectVal(l) || this.isObjectVal(r)) return !(l === r);
        return ln !== rn;
      }
      case "<": return ln < rn;
      case ">": return ln > rn;
      case "<=": return ln <= rn;
      case ">=": return ln >= rn;
      default: return NaN;
    }
  };
  Interpreter.prototype.lookupIdent = function (node) {
    var name = node.name;
    // 本地作用域优先，逐层向外查找（兼容函数闭包引用外层变量）
    var scope = this.env;
    while (scope) {
      if (scope.scalars[name] !== undefined) return scope.scalars[name];
      if (scope.slots[name]) return scope.slots[name].container;
      scope = scope.outer;
    }
    scope = this.env;
    while (scope) {
      if (scope.functions[name]) {
        var interp = this;
        var fnNode = scope.functions[name];
        return function (args) {
          var saved = interp.env;
          // 函数体使用独立作用域，局部变量不污染外层；outer 指向调用环境以兼容闭包
          var newEnv = { i: saved.i, backend: saved.backend, slots: {}, scalars: {}, functions: saved.functions, declaredNames: [], order: [], outer: saved };
          interp.env = newEnv;
          try {
            for (var k = 0; k < fnNode.params.length; k++) {
              var argVal = args[k];
              newEnv.scalars[fnNode.params[k]] = argVal;
            }
            var out;
            if (Array.isArray(fnNode.body)) {
              out = null;
              for (var bi = 0; bi < fnNode.body.length; bi++) {
                var st = fnNode.body[bi];
                if (st.type === "ExprStmt") out = interp.evalExpr(st.expr);
                else interp.execStatement(st);
              }
            } else {
              out = interp.evalExpr(fnNode.body);
            }
            interp.env = saved;
            return out;
          } catch (e) {
            interp.env = saved;
            throw e;
          }
        };
      }
      scope = scope.outer;
    }
    // 内建变量/函数
    var bv = this.backend.builtinValue(name);
    if (bv !== undefined) return bv;
    throw PineError("未定义的标识符 '" + name + "'", node.line);
  };
  Interpreter.prototype.evalMember = function (node) {
    var obj = this.evalExpr(node.obj);
    if (obj === null || obj === undefined) throw PineError("无法访问 '" + node.prop + "'", node.line);
    // 命名空间对象（普通 JS 对象）
    if ((typeof obj === "object" || typeof obj === "function") && obj.__pineNamespace) {
      var v = obj[node.prop];
      if (v === undefined) {
        if (obj.__unsupported) throw PineError(obj.__unsupported, node.line, node.col);
        throw PineError("命名空间中没有 '" + node.prop + "'", node.line);
      }
      return v;
    }
    throw PineError("无法在表达式中访问 '" + node.prop + "'", node.line);
  };
  Interpreter.prototype.evalCall = function (node) {
    var callee = this.evalExpr(node.callee);
    if (typeof callee !== "function") {
      throw PineError("'" + (node.callee.name || node.callee.prop || "?") + "' 不是可调用的函数", node.line);
    }
    var pos = [], named = {};
    for (var i = 0; i < node.args.length; i++) {
      var a = node.args[i];
      var v = this.evalExpr(a.value);
      if (a.name) named[a.name] = v;
      else pos.push(v);
    }
    return callee(pos, named, node);
  };
  Interpreter.prototype.evalExprStrict = function (node) {
    return this.evalExpr(node);
  };

  // ---------------------------------------------------------------- 站点变量池
  // 官方编译产物每根 K 线按固定顺序 new_var() 取回持久 series（引擎按“本根第 N 次分配”复用），
  // 本地是逐根解释：条件分支/短路会让“第 N 次分配”随 K 线漂移，后续所有指标状态整体错位。
  // 这里改为“按调用点取变量”：每个 AST 节点一个稳定 key，变量创建后按标识复用，
  // 与执行顺序无关；变量仍登记在引擎 ctx._vars 里，maxAdditionalDepth / prepare 照常工作。
  function PineVar(symbol) {
    // 语义复刻 charting_library bundle 内的 Var 类（引擎无 _vars 时兜底）
    this.mindepth = 0;
    this.original = NaN;
    this.modified = false;
    this._hist = null;
    this._histPos = 0;
    this.symbol = symbol;
  }
  PineVar.prototype.valueOf = function () { return this.get(0); };
  PineVar.prototype.get = function (n) {
    if (n === undefined || isNaN(n)) n = 0;
    n = n || 0;
    if (!this._hist) { this.mindepth = Math.max(this.mindepth, n); return NaN; }
    if (n >= this._hist.length) return NaN;
    return this._get(n);
  };
  PineVar.prototype.set = function (v) {
    if (!this._hist) return;
    this._hist[this._histPos] = v;
    this.modified = true;
  };
  PineVar.prototype.prepare = function (sym) {
    if (sym !== this.symbol) return;
    // 官方语义：新 bar 把当前值存档为 original 并开新历史槽；
    // 同一 bar 的 tick 更新保留当前槽值（同 bar 内 var 的更新在多次执行间共享），
    // 绝不重置回 original —— 否则 count := count + 1 会在每次 tick 都从旧值重算，重复出图。
    var isNew = sym.isNewBar || (typeof sym.index === "number" && this._lastIndex !== undefined && sym.index !== this._lastIndex);
    if (typeof sym.index === "number") this._lastIndex = sym.index;
    if (isNew) {
      this.original = this.get(0);
      if (!(this.modified && this._hist)) this.addHist();
    }
    this.modified = false;
  };
  PineVar.prototype.add_hist = function () { return this.addHist(); };
  PineVar.prototype.addHist = function () {
    if (!this._hist) {
      // 本地逐根解释：首次分配至少 10001 格历史，保证 dayofweek[1] 等回溯深度可用
      // （charting_library 的 ctx.symbol 无 isNewBar 字段，历史只能靠每根显式推进）。
      var size = 10001;
      this._hist = new Array(size);
      for (var i = 0; i < size; i++) this._hist[i] = NaN;
      this._histPos = -1;
    }
    this._histPos = Math.min(this._histPos + 1, this._hist.length);
    if (this._histPos === this._hist.length) {
      this._histPos = this._hist.length - 1;
      this._hist.shift();
      this._hist.push(NaN);
    }
    this._hist[this._histPos] = this.original;
  };
  PineVar.prototype._get = function (n) {
    if (this._hist === null) return NaN;
    var i = this._histPos - n;
    if (i < 0) i += this._hist.length;
    return this._hist[i];
  };
  PineVar.prototype.indexOf = function () { return -1; };
  PineVar.prototype.adopt = function () { return NaN; };

  // 引擎 Var.get 在“请求深度 > 已分配历史”时只报 not enough depth 并返回 NaN。
  // 本地是逐根解释：算法可能在第 0 根（此时值还是 NaN，历史还没建立）就提前 return，
  // 导致 mindepth 没学到，历史数组永远只有 1 格，之后 get(n>0) 全 NaN。
  // 这里改成“按需扩容”：把已有的历史整体后移，前面补 NaN，语义与深度足够时完全一致。
  function growVarHist(v, need) {
    var h = v && v._hist;
    if (!h || need <= h.length) return;
    var k = Math.max(need - h.length, h.length);          // 倍增，避免频繁搬移
    var next = new Array(h.length + k);
    for (var i = 0; i < k; i++) next[i] = NaN;
    for (var j = 0; j < h.length; j++) next[k + j] = h[j];
    v._hist = next;
    v._histPos += k;                                       // 最新值位置同步后移
  }
  function installHistGrowth(v) {
    var proto = (v && Object.getPrototypeOf(v)) || null;
    if (!proto || proto.__pineGrowHist || typeof proto.get !== "function") return;
    var origGet = proto.get;
    proto.get = function (n) {
      if (n === undefined || isNaN(n)) n = 0;
      n = n || 0;
      if (this._hist && n >= this._hist.length) growVarHist(this, n + 1);
      return origGet.call(this, n);
    };
    proto.__pineGrowHist = true;
  }

  // 引擎 Var 的 set() 在 _hist 尚未分配时是空操作；变量若在“本根 K 线”才被创建，
  // 当根就永远拿不到值。这里补一次初始历史分配（只影响显式调用它的地方）。
  function _ensureVarHist(v) {
    if (!v || v._hist) return;
    var f = v.add_hist || v.addHist;
    if (typeof f === "function") { try { f.call(v); } catch (e) {} }
  }

  function SitePool(engineCtx, symbol) {
    this.engine = engineCtx || null;
    this.symbol = symbol || ((engineCtx && engineCtx.symbol) || (engineCtx && engineCtx.model && engineCtx.model.symbol) || {});
    this.keys = {};     // 站点 key -> 变量序号
    this.count = 0;
    this.vars = [];     // 引擎 ctx 无 _vars 时的本地兜底变量
  }
  SitePool.prototype.fallback = function () {
    var e = this.engine;
    return !(e && Array.isArray(e._vars) && typeof e.new_var === "function");
  };
  SitePool.prototype.var = function (key) {
    var idx = this.keys[key];
    if (idx === undefined) { idx = this.count++; this.keys[key] = idx; }
    if (this.fallback()) {
      if (!this.vars[idx]) this.vars[idx] = new PineVar(this.symbol);
      installHistGrowth(this.vars[idx]);
      return this.vars[idx];
    }
    var vars = this.engine._vars;
    while (vars.length <= idx) {
      this.engine._varsIndex = vars.length;   // 强制 ctx.new_var() 追加新变量而不是复用旧槽位
      this.engine.new_var();
    }
    installHistGrowth(vars[idx]);
    return vars[idx];
  };
  SitePool.prototype.prepare = function (sym) {
    if (!this.fallback()) return;             // 引擎变量由 ctx.prepare() 统一 prepare
    for (var i = 0; i < this.vars.length; i++) if (this.vars[i]) this.vars[i].prepare(sym);
  };
  SitePool.prototype.maxDepth = function () {
    var m = 0;
    for (var i = 0; i < this.vars.length; i++) {
      var d = this.vars[i] && this.vars[i].mindepth;
      if (!isNaN(d) && d > m) m = d;
    }
    return m;
  };

  // Pine 实参归一化：命名参数先占位，位置参数再按“剩余形参”顺序填充。
  // 官方 label.new(bar_index, 0, text=...) / plot(close, "标题") 都依赖这个规则。
  function pineParams(args, named, names) {
    var out = { __extra: [] };
    args = args || [];
    named = named || {};
    var taken = {};
    for (var i = 0; i < names.length; i++) {
      if (named[names[i]] !== undefined) { out[names[i]] = named[names[i]]; taken[i] = true; }
    }
    var pi = 0;
    for (var j = 0; j < names.length; j++) {
      if (taken[j]) continue;
      if (pi < args.length) { out[names[j]] = args[pi++]; }
    }
    out.__extra = args.slice(pi);
    return out;
  }

  // na 既是值也是函数：na(x) 调用它，x == na / x != na 依赖哨兵标记
  function isNaVal(v) {
    if (v === null || v === undefined) return true;
    if (v && v.__pineNa === true) return true;
    if (typeof v === "number") return isNaN(v);
    if (v && typeof v.get === "function") { try { return isNaN(v.get(0)); } catch (e) { return true; } }
    return false;
  }
  // 作为函数调用时解释器传入的是实参数组（pos, named, node），需取第一个实参
  function naFn(v) { return isNaVal(Array.isArray(v) ? v[0] : v); }
  naFn.__pineNa = true;
  var NA_MARKER = naFn;
  function isNaSentinel(v) { return v === NA_MARKER || (v && v.__pineNa === true) || v === undefined; }

  // 为每个 AST 节点分配稳定站点 id（解释器/后端按站点取持久变量与绘图通道）
  function assignSiteIds(node, counter) {
    if (!node || typeof node !== "object") return counter;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) counter = assignSiteIds(node[i], counter);
      return counter;
    }
    if (typeof node.type === "string" && node.__sid === undefined) node.__sid = ++counter.n;
    for (var k in node) {
      if (k === "__sid") continue;
      var v = node[k];
      if (v && typeof v === "object") counter = assignSiteIds(v, counter);
    }
    return counter;
  }

  // ================================================================ 后端：StudyScript（库原生引擎）

  // ---------------------------------------------------------------- 通用辅助
  // Pine 同时支持位置参数与命名参数（ta.sma(close, 20) / ta.sma(source=close, length=20)），
  // 官方编译结果按形参顺序取值；这里用同一套形参名把两种写法归一化。
  function pineArgs(args, named, names) {
    var out = (args || []).slice();
    if (!named) return out;
    for (var i = 0; i < names.length; i++) {
      var nm = names[i];
      if (out[i] === undefined && named[nm] !== undefined) out[i] = named[nm];
    }
    return out;
  }

  // 取某次调用中第 i 个形参对应的 AST 节点（与 pineArgs 的位置/命名归一化规则一致）
  function pineArgNodeAt(node, names, i) {
    var list = (node && node.args) || [];
    var pos = [], byName = {};
    for (var k = 0; k < list.length; k++) {
      if (list[k].name) byName[list[k].name] = list[k].value; else pos.push(list[k].value);
    }
    if (i < pos.length) return pos[i];
    return byName[names[i]] || null;
  }

  // 脚本级“内建序列”名单。官方编译器会为每个被引用的名字分配一个持久 series 变量，
  // 每根 K 线固定赋值一次；这里在每根 K 线开头按固定顺序预分配同样的槽位，
  // 保证 new_var 序号池对齐（引擎按“第 N 次分配”复用持久变量）。
  // 官方内置函数形参顺序（Pine v6 参考文档），用于位置/命名参数混合写法的归一化
  var PLOT_PARAMS = ["series", "title", "color", "linewidth", "style", "trackprice", "histbase", "offset", "join", "editable", "show_last", "display", "format", "precision", "force_overlay"];
  var HLINE_PARAMS = ["price", "title", "color", "linestyle", "linewidth", "editable", "display"];
  var PLOTSHAPE_PARAMS = ["series", "title", "style", "location", "color", "offset", "text", "textcolor", "editable", "size", "show_last", "display", "format", "precision", "force_overlay"];
  var PLOTCHAR_PARAMS = ["series", "title", "char", "location", "color", "offset", "text", "textcolor", "editable", "size", "show_last", "display", "format", "precision", "force_overlay"];
  var PLOTARROW_PARAMS = ["series", "title", "colorup", "colordown", "offset", "minheight", "maxheight", "editable", "show_last", "display", "force_overlay"];
  var BGCOLOR_PARAMS = ["color", "offset", "editable", "show_last", "title", "display", "force_overlay"];
  var BARCOLOR_PARAMS = ["color", "offset", "editable", "show_last", "title", "display", "force_overlay"];
  var FILL_PARAMS = ["hline1", "hline2", "color", "title", "editable", "fillgaps", "display", "force_overlay"];
  var INDICATOR_PARAMS = ["title", "shorttitle", "overlay", "format", "precision", "scale", "max_bars_back", "timeframe", "timeframe_gaps", "explicit_plot_zorder", "max_lines_count", "max_labels_count", "max_boxes_count", "calc_bars_count", "max_polylines_count", "dynamic_requests", "behind_chart", "force_overlay"];

  var PINNED_SERIES = [
    "open", "high", "low", "close", "volume",
    "hl2", "hlc3", "ohlc4", "hlcc4",
    "bar_index", "time", "time_close",
    "year", "month", "dayofmonth", "dayofweek", "weekday", "weekofyear",
    "hour", "minute", "second"
  ];
  var PINNED_INDEX = {};
  PINNED_SERIES.forEach(function (n, i) { PINNED_INDEX[n] = i; });

  // 无分配伪 series（内建序列不可用时兜底，仅提供当前值）
  function frozenSeries(v) {
    return {
      __pineFrozen: true,
      get: function (n) { return (n ? NaN : v); },
      set: function () {},
      indexOf: function () { return NaN; },
      adopt: function () { return NaN; }
    };
  }

  // bar 时间（毫秒）
  function barTimeOf(ctx, Std) {
    var sym = (ctx && ctx.symbol) || {};
    try {
      if (typeof sym.bartime === "function") { var t = sym.bartime(); if (t !== null && t !== undefined && !isNaN(t)) return t; }
      if (typeof sym.bartime === "number" && !isNaN(sym.bartime)) return sym.bartime;
      if (typeof sym.time === "number" && !isNaN(sym.time)) return sym.time;
      if (Std && typeof Std.time === "function") { var t2 = Std.time(ctx); if (!isNaN(t2)) return t2; }
    } catch (e) { /* ignore */ }
    return NaN;
  }

  // 周期毫秒数（用于 time_close）
  function periodMsOf(ctx) {
    var sym = (ctx && ctx.symbol) || {};
    var per = String(sym.period || sym.resolution || "D");
    var m = /^(\d*)([SDWM])$/.exec(per);
    if (!m) return NaN;
    var mult = m[1] ? parseInt(m[1], 10) : 1;
    var unit = m[2];
    var base = unit === "S" ? 1000 : unit === "D" ? 86400000 : unit === "W" ? 604800000 : 2592000000;
    return mult * base;
  }

  // UTC 时间部件（Std.timepart 不可用时的等价实现，本项目数据为 Etc/UTC）
  function utcTimePart(ms, part) {
    if (!isFinite(ms)) return NaN;
    var d = new Date(ms);
    switch (part) {
      case "year": return d.getUTCFullYear();
      case "month": return d.getUTCMonth() + 1;
      case "dayofmonth": return d.getUTCDate();
      case "dayofweek": case "weekday": return d.getUTCDay() + 1;   // Pine：周日=1 … 周六=7
      case "weekofyear": {
        var start = Date.UTC(d.getUTCFullYear(), 0, 1);
        return Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - start) / 86400000 / 7) + 1;
      }
      case "hour": return d.getUTCHours();
      case "minute": return d.getUTCMinutes();
      case "second": return d.getUTCSeconds();
      default: return NaN;
    }
  }

  function StudyBackend(ctx, PineJS, pineSiteMap) {
    this.ctx = ctx;
    this.PineJS = PineJS || {};
    this.Std = (PineJS && PineJS.Std) || (typeof window !== "undefined" ? window.__pineStd : null) || {};
    if (typeof window !== "undefined") window.__pineStd = this.Std;
    this.isArray = false;
    this.mode = "study";
    this.phase = ctx.getPhase ? ctx.getPhase() : "runtime";
    this._warnings = ctx.getWarnings ? ctx.getWarnings() : null;
    // Pine 图形对象（line/label/box）注册表：挂到跨 bar 持久的宿主上（库 ctx 或 RuntimeCtx 的 _ctx）
    var host = (ctx && ctx._ctx) || ctx || {};
    if (!host.__pineSites) host.__pineSites = { lines: {}, labels: {}, boxes: {} };
    this._pineSites = host.__pineSites;
    this.__pineHost = host;
    this._pineSiteMap = pineSiteMap || null;
    // 站点变量池：按调用点复用持久变量，控制流不再影响变量分配
    if (!host.__pinePool || host.__pinePool.engine !== host) host.__pinePool = new SitePool(host, host.symbol);
    this._pool = host.__pinePool;
    if (ctx && typeof ctx.setPool === "function") ctx.setPool(this._pool);
    this._execCount = {};     // 站点 -> 本根 K 线执行次数（循环内重复调用也能各占一个变量）
    this._anonSite = 0;
    this._timeFn = null;      // time 既作序列又作函数 time(tf)
    // line/label/box 上限（官方 max_*_count，超出后自动删除最早的）
    var lim = pineSiteMap || {};
    this._limits = {
      lines: lim.maxLines > 0 ? lim.maxLines : 50,
      labels: lim.maxLabels > 0 ? lim.maxLabels : 50,
      boxes: lim.maxBoxes > 0 ? lim.maxBoxes : 50
    };
    if (!host.__pineDrawings) host.__pineDrawings = { lines: [], labels: [], boxes: [] };
    this._drawings = host.__pineDrawings;
  }
  StudyBackend.prototype.isMeta = function () { return this.phase === "meta"; };
  // ---- 站点变量 ----
  StudyBackend.prototype.siteKey = function (node, tag) {
    var sid = (node && node.__sid !== undefined) ? node.__sid : ("anon" + (++this._anonSite));
    var exec = this._execCount[sid] = (this._execCount[sid] || 0) + 1;
    return (tag || "s") + ":" + sid + "@" + exec;
  };
  StudyBackend.prototype.siteVar = function (key) { return this._pool.var(key); };
  // 供 Std.* 使用的子 ctx：把 Std 内部的 new_var 也接到站点池上（否则会随控制流漂移）
  StudyBackend.prototype.stdCtx = function (key) {
    var self = this;
    var real = this.ctx;
    var seq = 0;
    var p = Object.create(real || null);
    p.new_var = function (v) {
      var s = self._pool.var(key + "#" + (seq++));
      if (arguments.length > 0 && v !== undefined) s.set(v);
      return s;
    };
    p.new_unlimited_var = p.new_var;
    return p;
  };
  // 计算并写回持久序列：官方 ta.* / 内建函数每次调用都写回同一个持久变量
  StudyBackend.prototype.storeSite = function (node, calc) {
    var key = this.siteKey(node);
    return this.storeKey(key, calc);
  };
  // 指定 key 的算法写回（复合指标里多个中间序列共用一个站点前缀）
  StudyBackend.prototype.storeKey = function (key, calc) {
    var v = this._pool.var(key);
    v.set(calc(this.stdCtx(key), key));
    return v;
  };
  // ta.pivothigh / ta.pivotlow：在 rightbars 根之后确认枢轴（官方语义：左右两侧都必须更矮/更高）
  StudyBackend.prototype.pivotCalc = function (node, src, left, right, isHigh) {
    if (this.isMeta()) return this.ctx.series(NaN);
    var key = this.siteKey(node);
    var v = this._pool.var(key);
    var l = Math.max(0, Math.round(left) || 0);
    var r = Math.max(0, Math.round(right) || 0);
    if (l === 0 || r === 0) { v.set(NaN); return v; }
    var pivot = src.get(r);
    var ok = !isNaN(pivot);
    for (var k = 1; ok && k <= l; k++) {
      var a = src.get(r + k);
      if (isNaN(a) || (isHigh ? !(a < pivot) : !(a > pivot))) ok = false;
    }
    for (var j = 0; ok && j < r; j++) {
      var b = src.get(j);
      if (isNaN(b) || (isHigh ? !(b < pivot) : !(b > pivot))) ok = false;
    }
    v.set(ok ? pivot : NaN);
    return v;
  };
  // 算术表达式（close*open、hl2-close…）在 Pine 里仍是 series，官方会为它分配一个持久变量。
  // 本地解释器把它算成了普通数值，传到 ta.* 时就丢了历史。这里按“实参所在 AST 节点”建站点变量，
  // 每根 K 线把当次结果写回去，从而恢复与官方一致的 series 语义。
  StudyBackend.prototype.argSeries = function (node, v) {
    if (v && typeof v.get === "function") return v;      // 已经是 series
    if (v && v.__pineNa === true) v = NaN;
    if (this.isMeta()) return this.ctx.series(this.toNumSafe(v));
    var key = "arg:" + this.siteKey(node, "a");
    var s = this._pool.var(key);
    s.set(this.toNumSafe(v));
    return s;
  };

  // 把任意 Pine 值变成 Std 需要的“可取历史”的源（常量用只读伪 series，不额外分配变量）
  StudyBackend.prototype.srcOf = function (v) {
    if (this.isSeriesVal2(v)) return v;
    if (this.isMeta()) return this.ctx.series(this.toNumSafe(v));
    var n = this.toNumSafe(v);
    return {
      get: function (k) { return (k ? NaN : n); },
      set: function () {},
      indexOf: function () { return -1; },
      adopt: function () { return NaN; }
    };
  };
  StudyBackend.prototype.pinnedSeries = function (name) {
    var v = this._pool.var("builtin:" + name);
    if (this.phase === "meta") return this.ctx.series(this.builtinRaw(name));
    return v;
  };
  StudyBackend.prototype.drawingLimit = function (kind) { return this._limits[kind] || 50; };
  // 每根 K 线开头：准备站点变量池 + 预分配/赋值内建序列
  StudyBackend.prototype.prepareBar = function () {
    this._execCount = {};
    // 供“变量形式”的 ta.tr / ta.obv 判断本根是否已算过。
    // 注意：宿主每根 K 线都会 new 一个 backend，序号必须存在持久宿主上才不会归零。
    var seqHost = this.__pineHost || {};
    seqHost.__pineBarSeq = (seqHost.__pineBarSeq || 0) + 1;
    this._barSeq = seqHost.__pineBarSeq;
    var sym = (this.ctx && this.ctx.symbol) || (this.__pineHost && this.__pineHost.symbol) || {};
    this._pool.symbol = this._pool.symbol || sym;
    this._pool.prepare(sym);
    // 判断新 bar：charting_library 的 ctx.symbol 可能没有 isNewBar，用 index 变化兜底。
    // 新 bar 才 addHist（历史 +1 槽）；同一 bar 的 tick 只 set 覆盖当前槽，不污染历史。
    var host2 = this.__pineHost || {};
    var isNew = sym.isNewBar || (typeof sym.index === "number" && host2.__pineLastBarIndex !== undefined && sym.index !== host2.__pineLastBarIndex);
    if (typeof sym.index === "number") host2.__pineLastBarIndex = sym.index;
    for (var i = 0; i < PINNED_SERIES.length; i++) {
      var name = PINNED_SERIES[i];
      if (name === "time") continue;             // time 用 timeSeries() 承载
      var v = this._pool.var("builtin:" + name);
      // 显式推进历史槽位：charting_library 的 ctx.symbol 没有 isNewBar 字段，
      // PineVar.prepare 永远走“同根覆盖”分支，历史从不增长 → dayofweek[1]/close[1] 恒 NaN。
      // 每根新 bar 先 addHist 再 set，get(0)=当前根、get(n>0)=前 n 根。
      if (v && typeof v.addHist === "function" && isNew) v.addHist();
      v.set(this.builtinRaw(name));
    }
  };
  // 内建序列当前值（数字）
  StudyBackend.prototype.builtinRaw = function (name) {
    var ctx = this.ctx, Std = this.Std;
    function num(v) { return (v && typeof v.get === "function") ? toFixedNum(v.get(0)) : toFixedNum(v); }
    function std(name2, args) {
      var f = Std[name2];
      if (typeof f !== "function") return NaN;
      try { return toFixedNum(f.apply(null, args || [ctx])); } catch (e) { return NaN; }
    }
    var sym = (ctx && ctx.symbol) || {};
    switch (name) {
      case "open": return Std.open ? std("open") : toFixedNum(sym.open);
      case "high": return Std.high ? std("high") : toFixedNum(sym.high);
      case "low": return Std.low ? std("low") : toFixedNum(sym.low);
      case "close": return Std.close ? std("close") : toFixedNum(sym.close);
      case "volume": return Std.volume ? std("volume") : toFixedNum(sym.volume);
      case "hl2": return (this.builtinRaw("high") + this.builtinRaw("low")) / 2;
      case "hlc3": return (this.builtinRaw("high") + this.builtinRaw("low") + this.builtinRaw("close")) / 3;
      case "ohlc4": return (this.builtinRaw("open") + this.builtinRaw("high") + this.builtinRaw("low") + this.builtinRaw("close")) / 4;
      case "hlcc4": return (this.builtinRaw("high") + this.builtinRaw("low") + 2 * this.builtinRaw("close")) / 4;
      case "bar_index": return (typeof sym.index === "number") ? sym.index : NaN;
      case "time": return barTimeOf(ctx, Std);
      case "time_close": return barTimeOf(ctx, Std) + periodMsOf(ctx);
      case "timenow": return Date.now();
      case "year": case "month": case "dayofmonth": case "hour": case "minute": case "second":
      case "weekofyear": case "dayofweek": case "weekday": {
        var stdName = name === "weekday" ? "dayofweek" : name;
        var v = std(stdName);
        return isNaN(v) ? utcTimePart(barTimeOf(ctx, Std), name) : v;
      }
      default: return NaN;
    }
  };
  // time 需要同时支持 time[n] 与 time(tf)：用站点变量承载历史
  StudyBackend.prototype.timeSeries = function () {
    var self = this;
    if (this._timeFn) return this._timeFn;
    var tFn = function () { return barTimeOf(self.ctx, self.Std); };
    tFn.get = function (n) { var v = self.pinnedSeries("time"); return v ? v.get(n || 0) : NaN; };
    tFn.set = function () {};
    tFn.indexOf = function () { return NaN; };
    tFn.adopt = function () { return NaN; };
    this._timeFn = tFn;
    return tFn;
  };
  StudyBackend.prototype.seriesNew = function (v) {
    if (this.isMeta()) return this.ctx.series(v);
    return this._pool.var(this.siteKey(null, "tmp"));
  };
  StudyBackend.prototype.declSeries = function (node) {
    if (this.isMeta()) return this.ctx.series(NaN);
    return this._pool.var("decl:" + ((node && node.__sid !== undefined) ? node.__sid : ("anon" + (++this._anonSite))));
  };
  StudyBackend.prototype.seriesGet = function (s, n) { return s.get(n || 0); };
  StudyBackend.prototype.seriesSet = function (s, v) { s.set(v); };
  StudyBackend.prototype.seriesNa = function (s) { return isNaN(s.get(0)); };
  StudyBackend.prototype.stdCall = function (name, args) {
    try {
      var f = this.Std[name];
      return typeof f === "function" ? f.apply(null, args || []) : NaN;
    } catch (e) { return NaN; }
  };
  StudyBackend.prototype.tupleValues = function (arr) { return arr; };
  StudyBackend.prototype.warn = function (msg) {
    if (this._warnings && this._warnings.indexOf(msg) < 0) this._warnings.push(msg);
  };

  StudyBackend.prototype.builtinValue = function (name) {
    var ctx = this.ctx;
    // 内建序列：一律返回每根 K 线固定分配的那个持久变量（带完整历史，且不随控制流错位）
    if (Object.prototype.hasOwnProperty.call(PINNED_INDEX, name)) {
      if (name === "time") return this.timeSeries();
      return this.pinnedSeries(name);
    }
    if (name === "na") return NA_MARKER;
    switch (name) {
      case "timenow": return Date.now();
      case "tickerid": {
        var sym = (ctx && ctx.symbol) || {};
        if (sym.tickerid) return sym.tickerid;
        try { return this.Std.tickerid ? this.Std.tickerid(ctx) : ""; } catch (e) { return ""; }
      }
      case "syminfo": return this.namespace("syminfo");
      case "ta": return this.namespace("ta");
      case "math": return this.namespace("math");
      case "color": return this.namespace("color");
      case "barstate": return this.namespace("barstate");
      case "strategy": return this.namespace("strategy");
      case "input": return this.namespace("input");
      case "line": return this.namespace("line");
      case "label": return this.namespace("label");
      case "array": return this.namespace("array");
      case "table": return this.namespace("table");
      case "box": return this.namespace("box");
      case "linefill": return this.namespace("linefill");
      case "str": return this.namespace("str");
      case "text": return this.namespace("text");
      case "timeframe": return this.namespace("timeframe");
      case "barmerge": return this.namespace("barmerge");
      case "request": return this.namespace("request");
      case "plot": return this.namespace("plot");
      case "plotshape": return this.builtinFn("plotshape");
      case "shape": return this.namespace("shape");
      case "location": return this.namespace("location");
      case "size": return this.namespace("size");
      case "display": return this.namespace("display");
      case "format": return this.namespace("format");
      case "xloc": return { __pineNamespace: true, bar_index: "xloc.bar_index", bar_time: "xloc.bar_time" };
      case "yloc": return { __pineNamespace: true, price: "yloc.price", abovebar: "yloc.abovebar", belowbar: "yloc.belowbar" };
      case "extend": return { __pineNamespace: true, none: "extend.none", right: "extend.right", left: "extend.left", both: "extend.both" };
      case "plotchar": return this.builtinFn("plotchar");
      case "plotarrow": return this.builtinFn("plotarrow");
      case "hline": return this.builtinFn("hline");
      case "fill": return this.builtinFn("fill");
      case "bgcolor": return this.builtinFn("bgcolor");
      case "barcolor": return this.builtinFn("barcolor");
      case "alertcondition": return this.builtinFn("alertcondition");
      case "indicator": return this.builtinFn("indicator");
      case "strategyDecl": return this.builtinFn("strategyDecl");
      case "na": return NA_MARKER;
      case "nz": return this.builtinFn("nz");
      case "fixnan": return this.builtinFn("fixnan");
      case "tostring": return this.builtinFn("tostring");
      case "crossover": return this.builtinFn("crossover");
      case "crossunder": return this.builtinFn("crossunder");
      case "max": return this.builtinFn("max");
      case "min": return this.builtinFn("min");
      case "abs": return this.builtinFn("abs");
      case "sqrt": return this.builtinFn("sqrt");
      case "pow": return this.builtinFn("pow");
      case "exp": return this.builtinFn("exp");
      case "log": return this.builtinFn("log");
      case "log10": return this.builtinFn("log10");
      case "sign": return this.builtinFn("sign");
      case "floor": return this.builtinFn("floor");
      case "ceil": return this.builtinFn("ceil");
      case "round": return this.builtinFn("round");
      case "sin": return this.builtinFn("sin");
      case "cos": return this.builtinFn("cos");
      case "tan": return this.builtinFn("tan");
      case "atan": return this.builtinFn("atan");
      default:
        return undefined;
    }
  };
  StudyBackend.prototype.toNumSafe = function (v) {
    return (v && typeof v.get === "function") ? v.get(0) : toFixedNum(v);
  };
  StudyBackend.prototype.namespace = function (name) {
    var self = this;
    var ctx = this.ctx;
    var Std = this.Std;
    function P(fn) {
      return function (args, named, node) { return fn.call(self, args || [], named || {}, node); };
    }
    function S(fn) {
      return function (args, named, node) { return fn.call(self, args || [], named || {}, node); };
    }
    function seriesOf(v) { return self.srcOf(v); }
    var ns = { __pineNamespace: true };
    if (name === "array") return makeArrayNamespace(function (v) { return self.toNumSafe(v); });
    if (name === "line") return makeLineNamespace(function (v) { return self.toNumSafe(v); }, self);
    if (name === "label") return makeLabelNamespace(function (v) { return self.toNumSafe(v); }, self);
    if (name === "box") return makeBoxNamespace(function (v) { return self.toNumSafe(v); }, self);
    if (name === "table" || name === "linefill") {
      return { __pineNamespace: true, new: function () { return {}; }, delete: function () {}, cell: function () {} };
    }
    if (name === "ta") {
      function n1(v) { return self.toNumSafe(v); }
      function R(v) { return Math.round(self.toNumSafe(v)); }
      // 官方 Std 调用：数值直接来自库内实现，写回站点持久变量（带历史，供 [1] 引用）
      function stdStore(node, calc) { return self.storeSite(node, calc); }
      function TA(names, calc) {
        return function (pos, named, node) {
          var a = pineArgs(pos, named, names);
          if (self.isMeta()) {
            for (var mi = 0; mi < names.length; mi++) {
              if (/^source\d*$/.test(names[mi]) || names[mi] === "high" || names[mi] === "low") a[mi] = self.ctx.series(NaN);
            }
            return self.ctx.series(NaN);
          }
          // series 类形参：表达式（常量/算术结果）也要变成带历史的 series
          for (var i = 0; i < names.length; i++) {
            if (/^source\d*$/.test(names[i]) || names[i] === "high" || names[i] === "low") {
              a[i] = self.argSeries(pineArgNodeAt(node, names, i), a[i]);
            }
          }
          return stdStore(node, function (sc, key) { return calc(a, sc, key); });
        };
      }
      ns.sma = TA(["source", "length"], function (a, sc) { return Std.sma ? Std.sma(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.ema = TA(["source", "length"], function (a, sc) { return Std.ema ? Std.ema(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.rma = TA(["source", "length", "handle_na"], function (a, sc) { return Std.rma ? Std.rma(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.wma = TA(["source", "length"], function (a, sc) { return Std.wma ? Std.wma(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.swma = TA(["source"], function (a) { return Std.swma ? Std.swma(self.srcOf(a[0])) : NaN; });
      ns.vwma = TA(["source", "length"], function (a, sc) { return Std.vwma ? Std.vwma(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.change = TA(["source", "length"], function (a) {
        var src = self.srcOf(a[0]);
        var len = a[1] === undefined ? 1 : R(a[1]);
        return src.get(0) - src.get(len);
      });
      ns.mom = TA(["source", "length"], function (a) {
        var src = self.srcOf(a[0]);
        return src.get(0) - src.get(a[1] === undefined ? 10 : R(a[1]));
      });
      ns.momentum = ns.mom;
      ns.cum = TA(["source"], function (a, sc) { return Std.cum ? Std.cum(self.srcOf(a[0]).get(0), sc) : NaN; });
      ns.correlation = TA(["source1", "source2", "length"], function (a, sc) {
        return Std.correlation ? Std.correlation(self.srcOf(a[0]), self.srcOf(a[1]), R(a[2]), sc) : NaN;
      });
      ns.highest = TA(["source", "length"], function (a, sc) { return Std.highest ? Std.highest(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.lowest = TA(["source", "length"], function (a, sc) { return Std.lowest ? Std.lowest(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.highestbars = TA(["source", "length"], function (a, sc) { return Std.highestbars ? Std.highestbars(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.lowestbars = TA(["source", "length"], function (a, sc) { return Std.lowestbars ? Std.lowestbars(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.stdev = TA(["source", "length"], function (a, sc) { return Std.stdev ? Std.stdev(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.dev = TA(["source", "length"], function (a, sc) { return Std.dev ? Std.dev(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.variance = TA(["source", "length"], function (a, sc) { return Std.variance ? Std.variance(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.roc = TA(["source", "length"], function (a) { return Std.roc ? Std.roc(self.srcOf(a[0]), R(a[1])) : NaN; });
      ns.percentrank = TA(["source", "length"], function (a) { return Std.percentrank ? Std.percentrank(self.srcOf(a[0]), R(a[1])) : NaN; });
      ns.rising = TA(["source", "length"], function (a) { return Std.rising ? Std.rising(self.srcOf(a[0]), a[1] === undefined ? 1 : R(a[1])) : NaN; });
      ns.falling = TA(["source", "length"], function (a) { return Std.falling ? Std.falling(self.srcOf(a[0]), a[1] === undefined ? 1 : R(a[1])) : NaN; });
      ns.cross = TA(["source1", "source2"], function (a, sc) { return Std.cross ? (Std.cross(n1(a[0]), n1(a[1]), sc) ? 1 : 0) : NaN; });
      ns.crossover = TA(["source1", "source2"], function (a, sc) { return Std.cross ? (Std.cross(self.srcOf(a[0]), self.srcOf(a[1]), sc) ? 1 : 0) : NaN; });
      ns.crossunder = TA(["source1", "source2"], function (a, sc) {
        if (!Std.cross) return NaN;
        return Std.cross(self.srcOf(a[1]), self.srcOf(a[0]), sc) ? 1 : 0;
      });
      ns.rsi = function (pos, named, node) {
        var a = pineArgs(pos, named, ["source", "length"]);
        if (self.isMeta()) return self.ctx.series(NaN);
        var src = self.srcOf(a[0]), len = R(a[1]) || 14;
        var key = self.siteKey(node);
        // 官方：rsi = 100 - 100/(1 + rma(max(change,0))/rma(abs(change)))
        var chg = self.storeKey(key + "c", function () { return Std.change(src); });
        var upS = self.storeKey(key + "u", function () { return Math.max(chg.get(0), 0); });
        // 官方：下跌分量只取下跌部分（max(-change,0)），不是 abs(change)
        var dnS = self.storeKey(key + "d", function () { return Math.max(-chg.get(0), 0); });
        return self.storeKey(key, function (sc) {
          return Std.rsi ? Std.rsi(Std.rma(upS, len, sc), Std.rma(dnS, len, sc)) : NaN;
        });
      };
      ns.atr = TA(["length", "maType"], function (a, sc) { return Std.atr ? Std.atr(R(a[0]) || 14, sc) : NaN; });
      // Pine 里 ta.tr / ta.obv / ta.accdist 等既是变量也是函数：把结果写到固定站点变量上，
      // 既可以直接当 series 用（plot(ta.tr)），也可以调用（ta.tr(true)）。
      function varLike(key, compute, callFn) {
        function series() {
          if (self.isMeta()) return null;
          var v = self._pool.var(key);
          if (v && !v._hist) _ensureVarHist(v);
          if (v.__barSeq !== self._barSeq) {
            v.__barSeq = self._barSeq;
            v.set(compute(self.stdCtx(key)));
          }
          return v;
        }
        var fn = function (pos, named, node) {
          if (self.isMeta()) return self.ctx.series(NaN);
          if (callFn) return callFn(pos, named, node, series);
          return series();
        };
        fn.get = function (n) { var v = series(); return v ? v.get(n || 0) : NaN; };
        fn.set = function () {};
        fn.indexOf = function () { return -1; };
        fn.adopt = function () { return NaN; };
        fn.valueOf = function () { return fn.get(0); };
        return fn;
      }
      ns.tr = varLike("ta.tr", function (sc) { return Std.tr ? Std.tr(true, sc) : NaN; },
        function (pos, named, node, series) {
          var a = pineArgs(pos, named, ["handle_na"]);
          if (a[0] === undefined || a[0] === true) return series();
          return self.storeSite(node, function (sc) { return Std.tr ? Std.tr(!!a[0], sc) : NaN; });
        });
      ns.sum = TA(["source", "length"], function (a, sc) { return Std.sum ? Std.sum(self.srcOf(a[0]), R(a[1]), sc) : NaN; });
      ns.linreg = TA(["source", "length", "offset"], function (a) { return Std.linreg ? Std.linreg(self.srcOf(a[0]), R(a[1]), a[2] === undefined ? 0 : R(a[2])) : NaN; });
      ns.sar = TA(["start", "inc", "max"], function (a, sc) { return Std.sar ? Std.sar(n1(a[0]), n1(a[1]), n1(a[2]), sc) : NaN; });
      ns.alma = TA(["source", "length", "offset", "sigma"], function (a) { return Std.alma ? Std.alma(self.srcOf(a[0]), R(a[1]), n1(a[2]), n1(a[3])) : NaN; });
      ns.stoch = TA(["source", "high", "low", "length"], function (a, sc) {
        return Std.stoch ? Std.stoch(self.srcOf(a[0]), a[1] === undefined ? self.pinnedSeries("high") : self.srcOf(a[1]),
          a[2] === undefined ? self.pinnedSeries("low") : self.srcOf(a[2]), R(a[3]), sc) : NaN;
      });
      ns.tsi = TA(["source", "short_length", "long_length"], function (a, sc) {
        return Std.tsi ? Std.tsi(self.srcOf(a[0]), R(a[1]), R(a[2]), sc) : NaN;
      });
      // 官方 ta.supertrend 返回元组 [line, dir]
      ns.supertrend = function (pos, named, node) {
        var a = pineArgs(pos, named, ["factor", "atrPeriod"]);
        if (self.isMeta()) return [self.ctx.series(NaN), self.ctx.series(0)];
        var key = self.siteKey(node);
        var lineV = self._pool.var(key), dirV = self._pool.var(key + "d");
        var r = Std.supertrend ? Std.supertrend(n1(a[0]), R(a[1]), self.stdCtx(key)) : [NaN, 0];
        lineV.set(r[0]);
        dirV.set(r[1]);
        return [lineV, dirV];
      };
      ns.accdist = varLike("ta.accdist", function (sc) { return Std.accdist ? Std.accdist(sc) : NaN; });
      ns.ad = ns.accdist;
      ns.obv = varLike("ta.obv", function (sc) {
        var cl = self.pinnedSeries("close"), vol = self.pinnedSeries("volume");
        var up = cl.get(0) > cl.get(1) ? 1 : (cl.get(0) < cl.get(1) ? -1 : 0);
        return Std.cum ? Std.cum(up * vol.get(0), sc) : NaN;
      });
      ns.bb = function (pos, named, node) {
        var a = pineArgs(pos, named, ["source", "length", "mult"]);
        if (self.isMeta()) return [self.ctx.series(NaN), self.ctx.series(NaN), self.ctx.series(NaN)];
        var src = self.srcOf(a[0]), len = R(a[1]) || 20, mult = a[2] === undefined ? 2 : n1(a[2]);
        var key = self.siteKey(node);
        var mid = self.storeKey(key, function (sc) { return Std.sma(src, len, sc); });
        var sd = self.storeKey(key + "sd", function (sc) { return Std.stdev(src, len, sc); });
        var up = self.storeKey(key + "u", function () { return NaN; });
        var lo = self.storeKey(key + "l", function () { return NaN; });
        var mv = self.toNumSafe(mid), sv = self.toNumSafe(sd);
        up.set(mv + mult * sv);
        lo.set(mv - mult * sv);
        return [mid, up, lo];
      };
      ns.bbw = TA(["source", "length", "mult"], function (a, sc) {
        var src = self.srcOf(a[0]), len = R(a[1]) || 20, mult = a[2] === undefined ? 2 : n1(a[2]);
        var mid = Std.sma(src, len, sc), sd = Std.stdev(src, len, sc);
        return mid ? 2 * mult * sd / mid : NaN;
      });
      ns.kc = function (pos, named, node) {
        var a = pineArgs(pos, named, ["source", "length", "mult", "useTrueRange", "maType"]);
        if (self.isMeta()) return [self.ctx.series(NaN), self.ctx.series(NaN), self.ctx.series(NaN)];
        var src = self.srcOf(a[0]), len = R(a[1]) || 20, mult = a[2] === undefined ? 2 : n1(a[2]);
        var key = self.siteKey(node);
        var mid = self.storeKey(key, function (sc) { return Std.sma(src, len, sc); });
        var rng = self.storeKey(key + "r", function (sc) { return Std.atr(len, sc); });
        var up = self.storeKey(key + "u", function () { return NaN; });
        var lo = self.storeKey(key + "l", function () { return NaN; });
        var mv = self.toNumSafe(mid), rv = self.toNumSafe(rng);
        up.set(mv + mult * rv);
        lo.set(mv - mult * rv);
        return [mid, up, lo];
      };
      ns.macd = function (pos, named, node) {
        var a = pineArgs(pos, named, ["source", "fastlen", "slowlen", "siglen"]);
        if (self.isMeta()) return [self.ctx.series(NaN), self.ctx.series(NaN), self.ctx.series(NaN)];
        var src = self.srcOf(a[0]);
        var fast = R(a[1]) || 12, slow = R(a[2]) || 26, sig = R(a[3]) || 9;
        var key = self.siteKey(node);
        var macdS = self.storeKey(key + "m", function (sc) {
          return Std.ema(src, fast, sc) - Std.ema(src, slow, sc);
        });
        var sigS = self.storeKey(key + "s", function (sc) { return Std.ema(macdS, sig, sc); });
        var histS = self.storeKey(key + "h", function () { return NaN; });
        histS.set(self.toNumSafe(macdS) - self.toNumSafe(sigS));
        return [macdS, sigS, histS];
      };
      ns.pivothigh = function (pos, named, node) {
        var a = pineArgs(pos, named, ["source", "leftbars", "rightbars"]);
        var left, right, src;
        // ta.pivothigh(leftbars, rightbars) 与 ta.pivothigh(source, leftbars, rightbars) 两种签名
        if (a.length <= 2 && named.leftbars === undefined && named.source === undefined) {
          src = self.pinnedSeries("high"); left = R(a[0]); right = R(a[1]);
        } else {
          src = self.srcOf(a[0]); left = R(a[1]); right = R(a[2]);
        }
        return self.pivotCalc(node, src, left, right, true);
      };
      ns.pivotlow = function (pos, named, node) {
        var a = pineArgs(pos, named, ["source", "leftbars", "rightbars"]);
        var left, right, src;
        if (a.length <= 2 && named.leftbars === undefined && named.source === undefined) {
          src = self.pinnedSeries("low"); left = R(a[0]); right = R(a[1]);
        } else {
          src = self.srcOf(a[0]); left = R(a[1]); right = R(a[2]);
        }
        return self.pivotCalc(node, src, left, right, false);
      };
      ns.median = TA(["source", "length"], function (a) {
        var src = self.srcOf(a[0]), len = R(a[1]) || 3;
        var vals = [];
        for (var i = 0; i < len; i++) {
          var v = src.get(i);
          if (isNaN(v)) return NaN;
          vals.push(v);
        }
        vals.sort(function (x, y) { return x - y; });
        var h = Math.floor(vals.length / 2);
        return vals.length % 2 ? vals[h] : (vals[h - 1] + vals[h]) / 2;
      });
      ns.wpr = TA(["length"], function (a, sc) {
        var hi = Std.highest(self.pinnedSeries("high"), R(a[0]) || 14, sc);
        var lo = Std.lowest(self.pinnedSeries("low"), R(a[0]) || 14, sc);
        var cl = self.toNumSafe(self.pinnedSeries("close"));
        return (hi - lo) === 0 ? NaN : -100 * (hi - cl) / (hi - lo);
      });
      ns.cci = TA(["source", "length"], function (a, sc) {
        var src = self.srcOf(a[0]), len = R(a[1]) || 20;
        var avg = Std.sma(src, len, sc);
        var dv = Std.dev(src, len, sc);
        return dv === 0 ? NaN : (src.get(0) - avg) / (0.015 * dv);
      });
      ns.cmo = function (pos, named, node) {
        var a = pineArgs(pos, named, ["source", "length"]);
        if (self.isMeta()) return self.ctx.series(NaN);
        var src = self.srcOf(a[0]), len = R(a[1]) || 14;
        var key = self.siteKey(node);
        var chg = self.storeKey(key + "c", function () { return Std.change(src); });
        var upS = self.storeKey(key + "u", function () { return Math.max(chg.get(0), 0); });
        var dnS = self.storeKey(key + "d", function () { return Math.max(-chg.get(0), 0); });
        return self.storeKey(key, function (sc) {
          var up = Std.rma(upS, len, sc), dn = Std.rma(dnS, len, sc);
          return (up + dn) === 0 ? NaN : 100 * (up - dn) / (up + dn);
        });
      };
      ns.hma = TA(["source", "length"], function (a, sc, key) {
        var src = self.srcOf(a[0]), len = R(a[1]) || 9;
        var half = Std.wma(src, Math.round(len / 2), sc);
        var full = Std.wma(src, len, sc);
        var diff = self.storeKey(key + "d", function () { return NaN; });
        diff.set(2 * half - full);
        return Std.wma(diff, Math.round(Math.sqrt(len)), sc);
      });
      ns.vwap = TA(["source", "anchor", "stdev_mult"], function (a, sc) {
        var src = self.srcOf(a[0] === undefined ? self.pinnedSeries("hlc3") : a[0]);
        var vol = self.pinnedSeries("volume");
        var day = self.pinnedSeries("dayofmonth");
        var newDay = !isNaN(day.get(1)) && day.get(1) !== day.get(0);
        var num = sc.new_var(0), den = sc.new_var(0);
        var nsum = newDay ? 0 : (isNaN(num.get(1)) ? 0 : num.get(1));
        var dsum = newDay ? 0 : (isNaN(den.get(1)) ? 0 : den.get(1));
        var v = vol.get(0);
        nsum += src.get(0) * v;
        dsum += v;
        num.set(nsum);
        den.set(dsum);
        return dsum === 0 ? NaN : nsum / dsum;
      });
      return ns;
    }
    if (name === "math") {
      var MATH_FNS = ["max", "min", "abs", "sqrt", "pow", "exp", "log", "log10", "sign", "floor", "ceil", "round", "sin", "cos", "tan", "atan", "acos", "asin", "atan2"];
      var self2 = this;
      function mathCalc(fn, args2) {
        if (fn === "max") return Math.max.apply(null, args2);
        if (fn === "min") return Math.min.apply(null, args2);
        if (fn === "pow") return Math.pow(args2[0], args2[1]);
        if (fn === "atan") return Math.atan(args2[0]);
        if (fn === "atan2") return Math.atan2(args2[0], args2[1]);
        if (fn === "round") return Math.round(args2[0]);
        var f = Math[fn];
        return f ? f(args2[0]) : NaN;
      }
      MATH_FNS.forEach(function (fn) {
        ns[fn] = P(function (a, named, node) {
          var hasSeries = a.some(function (x) { return self2.isSeriesVal2(x); });
          var nums = a.map(function (x) { return self2.toNumSafe(x); });
          var v = mathCalc(fn, nums);
          if (!hasSeries) return v;
          return self2.storeSite(node, function () { return v; });
        });
      });
      ns.negative = P(function (a, named, node) {
        var v = -self2.toNumSafe(a[0]);
        if (!self2.isSeriesVal2(a[0])) return v;
        return self2.storeSite(node, function () { return v; });
      });
      ns.pi = Math.PI;
      ns.sum = P(function (a, named, node) {
        var src = self2.srcOf(a[0]);
        var len = Math.max(1, Math.round(self2.toNumSafe(a[1])) || 1);
        var s = 0;
        for (var i = 0; i < len; i++) { var v = self2.toNumSafe(src.get(i)); if (isNaN(v)) return self2.storeSite(node, function () { return NaN; }); s += v; }
        return self2.storeSite(node, function () { return s; });
      });
      ns.random = P(function (a) {
        var lo = a.length > 0 ? self2.toNumSafe(a[0]) : 0;
        var hi = a.length > 1 ? self2.toNumSafe(a[1]) : 1;
        return lo + Math.random() * (hi - lo);
      });
      return ns;
    }
    if (name === "color") return ctx.color;
    if (name === "barstate") {
      var bs = ctx.barstate || {};
      return {
        __pineNamespace: true,
        islast: !!bs.isLast,
        isconfirmed: !!bs.isconfirmed,
        isnew: !!bs.isnew,
        isfirst: !!bs.isfirst,
        istimeout: !!bs.istimeout
      };
    }
    if (name === "syminfo") {
      var ticker = (this.builtinValue("tickerid"));
      var sym = (ctx && ctx.symbol) || {};
      var base = sym.basecurrency || sym.currency || (String(ticker).indexOf(":") >= 0 ? String(ticker).split(":")[1] : ticker);
      return {
        __pineNamespace: true,
        ticker: ticker, tickersymbol: ticker, tickerid: ticker,
        currency: sym.currency || "", basecurrency: sym.basecurrency || base,
        description: sym.description || ticker, mintick: sym.mintick || NaN, pointvalue: sym.pointvalue || NaN,
        prec: sym.prec || 0, pricescale: sym.pricescale || 1, session: sym.session || "", timezone: sym.timezone || "UTC",
        type: sym.type || "", isheikinashi: false, root: (String(ticker).split(".")[0] || ticker)
      };
    }
    if (name === "strategy") {
      var ns = {
        long: 1, short: -1,
        fixed: "strategy.fixed", cash: "strategy.cash", percent_of_equity: "strategy.percent_of_equity",
        commission_percent: "strategy.commission.percent", commission_fixed: "strategy.commission.fixed",
        commission: { __pineNamespace: true, percent: "strategy.commission.percent", fixed: "strategy.commission.fixed" },
        entry: P(function (a) { return 0; }),
        exit: P(function (a) { return 0; }),
        close: P(function (a) { return 0; }),
        cancel: P(function (a) { return 0; }),
        order: P(function (a) { return 0; }),
        position_size: self.storeKey("strategy:position_size", function () { return 0; }),
        position_avg_price: self.storeKey("strategy:position_avg_price", function () { return NaN; }),
        equity: self.storeKey("strategy:equity", function () { return NaN; }),
        initial_capital: 0,
        openprofit: self.storeKey("strategy:openprofit", function () { return NaN; })
      };
      function strategyDeclFn(args, named) { return ctx.strategyDecl(args, named); }
      Object.keys(ns).forEach(function (k) { strategyDeclFn[k] = ns[k]; });
      strategyDeclFn.__pineNamespace = true;
      return strategyDeclFn;
    }
    if (name === "input") return ctx.input;
    if (name === "str") return makeStrNamespace(self);
    if (name === "text") {
      return { __pineNamespace: true, align_left: "text.align_left", align_right: "text.align_right", align_center: "text.align_center" };
    }
    if (name === "timeframe") return makeTimeframeNamespace(ctx, function (v) { return self.toNumSafe(v); });
    if (name === "barmerge") {
      return { __pineNamespace: true, gaps_on: "barmerge.gaps_on", gaps_off: "barmerge.gaps_off", lookahead_on: "barmerge.lookahead_on", lookahead_off: "barmerge.lookahead_off" };
    }

    if (name === "shape") {
      return {
        __pineNamespace: true,
        triangleup: "triangleup", triangledown: "triangledown", xcross: "xcross", circle: "circle",
        square: "square", diamond: "diamond", labelup: "labelup", labeldown: "labeldown",
        arrowup: "arrowup", arrowdown: "arrowdown", cross: "cross", flag: "flag"
      };
    }
    if (name === "location") {
      return {
        __pineNamespace: true,
        abovebar: "abovebar", belowbar: "belowbar", absolute: "absolute", top: "top", bottom: "bottom",
        left: "left", right: "right"
      };
    }
    if (name === "size") {
      return { __pineNamespace: true, tiny: "tiny", small: "small", normal: "normal", large: "large", huge: "huge", auto: "auto" };
    }
    if (name === "display") {
      return { __pineNamespace: true, none: "display.none", all: "display.all", price_scale: "display.price_scale", status_line: "display.status_line" };
    }
    if (name === "format") {
      return { __pineNamespace: true, price: "price", volume: "volume", percent: "percent" };
    }
    if (name === "plot") {
      var plotFn = this.builtinFn("plot");
      var styleMap = {
        style_line: "plot.style_line", style_histogram: "plot.style_histogram", style_cross: "plot.style_cross",
        style_area: "plot.style_area", style_columns: "plot.style_columns", style_circles: "plot.style_circles",
        style_stepline: "plot.style_stepline", style_linebr: "plot.style_linebr", style_areabr: "plot.style_areabr"
      };
      Object.keys(styleMap).forEach(function (k) { plotFn[k] = styleMap[k]; });
      plotFn.__pineNamespace = true;
      return plotFn;
    }
    if (name === "request") {
      return {
        __pineNamespace: true,
        security: P(function (a, n, node) { return self.requestSecurity(a, node); }),
        financial: P(function (a, n, node) { return self.requestSecurity(a, node); })
      };
    }
    return ns;
  };
  StudyBackend.prototype.requestSecurity = function (args, node) {
    var expr = args && args.length > 2 ? args[2] : undefined;
    if (this.isSeriesVal2(expr) || Array.isArray(expr)) return expr;
    return this.storeSite(node, function () { return this.toNumSafe(expr); });
  };
  StudyBackend.prototype.isSeriesVal2 = function (v) {
    return v !== null && v !== undefined && typeof v === "object" && typeof v.get === "function";
  };
  // 官方 crossover/crossunder 走 Std.cross（在站点变量里保存符号，跨 bar 比较）
  StudyBackend.prototype.crossFunc = function (a, b, dir, node) {
    var Std = this.Std;
    if (!Std.cross) return NaN;
    var s1 = this.srcOf(dir > 0 ? a : b), s2 = this.srcOf(dir > 0 ? b : a);
    return this.storeSite(node, function (sc) { return Std.cross(s1, s2, sc) ? 1 : 0; });
  };
  StudyBackend.prototype.builtinFn = function (name) {
    var self = this;
    var ctx = this.ctx;
    var Std = this.Std;
    function num(v) { return self.toNumSafe(v); }
    switch (name) {
      case "plot": {
        return function (args, named) { return ctx.plot(args, named); };
      }
      case "hline": {
        return function (args, named) { return ctx.hline(args, named); };
      }
      case "fill": {
        return function (args, named) { return ctx.fill(args, named); };
      }
      case "plotshape":
      case "plotchar":
      case "plotarrow": {
        return function (args, named) { return ctx.shapePlot ? ctx.shapePlot(name, args, named) : null; };
      }
      case "bgcolor": {
        return function (args, named) { return ctx.bgcolor ? ctx.bgcolor(args, named) : null; };
      }
      case "barcolor": {
        return function (args, named) { return ctx.barcolor ? ctx.barcolor(args, named) : null; };
      }
      case "alertcondition": {
        return function () { return null; };
      }
      case "indicator": {
        return function (args, named) { return ctx.indicator(args, named); };
      }
      case "strategyDecl": {
        return function (args, named) { return ctx.strategyDecl(args, named); };
      }
      case "na": {
        return function (args) { return isNaVal(args[0]); };
      }
      case "nz": {
        return function (args) {
          var v = args[0], fallback = args[1];
          var n = self.toNumSafe(v);
          if (!isNaN(n)) return n;
          return fallback !== undefined ? self.toNumSafe(fallback) : 0;
        };
      }
      case "fixnan": {
        return function (args, named, node) {
          if (self.isMeta()) return self.ctx.series(NaN);
          var key = self.siteKey(node);
          var v = self.storeKey(key, function (sc) { return Std.fixnan ? Std.fixnan(num(args[0]), sc) : NaN; });
          return v;
        };
      }
      case "tostring": {
        return function (args) { return self.tostring(args); };
      }
      case "crossover": {
        return function (args, named, node) { return self.crossFunc(args[0], args[1], 1, node); };
      }
      case "crossunder": {
        return function (args, named, node) { return self.crossFunc(args[0], args[1], -1, node); };
      }
      case "max": case "min": {
        var isMax = name === "max";
        return function (args, named, node) {
          var anySeries = args.some(function (x) { return self.isSeriesVal2(x); });
          var nums = args.map(num);
          var v = isMax ? Math.max.apply(null, nums) : Math.min.apply(null, nums);
          if (!anySeries) return v;
          return self.storeSite(node, function () { return v; });
        };
      }
      case "abs": case "sqrt": case "exp": case "log": case "log10": case "sign":
      case "floor": case "ceil": case "round": case "sin": case "cos": case "tan": case "atan": {
        var fname = name;
        return function (args, named, node) {
          var n = num(args[0]);
          var out;
          if (fname === "abs") out = Math.abs(n);
          else if (fname === "sqrt") out = Math.sqrt(n);
          else if (fname === "exp") out = Math.exp(n);
          else if (fname === "log") out = Math.log(n);
          else if (fname === "log10") out = Math.log10 ? Math.log10(n) : Math.log(n) / Math.LN10;
          else if (fname === "sign") out = isNaN(n) ? NaN : (n > 0 ? 1 : n < 0 ? -1 : 0);
          else if (fname === "floor") out = Math.floor(n);
          else if (fname === "ceil") out = Math.ceil(n);
          else if (fname === "round") out = Math.round(n);
          else if (fname === "sin") out = Math.sin(n);
          else if (fname === "cos") out = Math.cos(n);
          else if (fname === "tan") out = Math.tan(n);
          else if (fname === "atan") out = Math.atan(n);
          if (!self.isSeriesVal2(args[0])) return out;
          return self.storeSite(node, function () { return out; });
        };
      }
      default:
        throw PineError("未知内建函数 '" + name + "'");
    }
  };
  StudyBackend.prototype.tostring = function (args) {
    var v = args[0];
    if (args.length > 1) {
      var fmt = String(args[1]);
      var n = this.toNumSafe(v);
      var m = /\.(\d+)[fF]/.exec(fmt);
      if (m) return n.toFixed(parseInt(m[1], 10));
      return String(Math.round(n));
    }
    if (this.isSeriesVal2(v)) return String(this.toNumSafe(v));
    return String(v);
  };

  // ================================================================ 后端：数组（策略回测）

  // 滚动窗口工具
  function rollingWindow(arr, i, len, fn) {
    var start = Math.max(0, i - len + 1);
    var out = [];
    for (var k = start; k <= i; k++) out.push(arr[k]);
    return fn(out, i);
  }

  function arraySma(arr, len) {
    var out = new Array(arr.length);
    var sum = 0;
    for (var i = 0; i < arr.length; i++) {
      sum += isNaN(arr[i]) ? 0 : arr[i];
      if (i >= len) sum -= isNaN(arr[i - len]) ? 0 : arr[i - len];
      out[i] = i >= len - 1 ? sum / len : NaN;
    }
    return out;
  }
  function arrayEma(arr, len) {
    var out = new Array(arr.length);
    var k = 2 / (len + 1);
    var seed = null;
    for (var i = 0; i < arr.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      if (seed === null) {
        var s = 0;
        for (var j = 0; j < len; j++) s += isNaN(arr[j]) ? 0 : arr[j];
        seed = s / len;
        out[i] = seed;
      } else {
        seed = (isNaN(arr[i]) ? 0 : arr[i]) * k + seed * (1 - k);
        out[i] = seed;
      }
    }
    return out;
  }
  function arrayRma(arr, len) {
    // 与 Pine 一致：前 len 根用 sma 播种
    var out = new Array(arr.length);
    var seed = null;
    for (var i = 0; i < arr.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      if (seed === null) {
        var s = 0;
        for (var j = 0; j < len; j++) s += (isNaN(arr[j]) ? 0 : arr[j]);
        seed = s / len;
        out[i] = seed;
      } else {
        seed = (seed * (len - 1) + (isNaN(arr[i]) ? 0 : arr[i])) / len;
        out[i] = seed;
      }
    }
    return out;
  }
  function arrayWma(arr, len) {
    var out = new Array(arr.length);
    var wsum = len * (len + 1) / 2;
    for (var i = 0; i < arr.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      var s = 0;
      for (var j = 0; j < len; j++) s += arr[i - j] * (len - j);
      out[i] = s / wsum;
    }
    return out;
  }
  function arrayRollingExtreme(arr, len, isMax) {
    var out = new Array(arr.length);
    var best = isMax ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    for (var i = 0; i < arr.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      var v = isMax ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
      for (var j = 0; j < len; j++) {
        var x = arr[i - j];
        if (isNaN(x)) continue;
        v = isMax ? Math.max(v, x) : Math.min(v, x);
      }
      out[i] = (isMax ? v === Number.NEGATIVE_INFINITY : v === Number.POSITIVE_INFINITY) ? NaN : v;
    }
    return out;
  }
  function arrayStdev(arr, len, population) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      var sum = 0, cnt = 0;
      for (var j = 0; j < len; j++) {
        var x = arr[i - j];
        if (!isNaN(x)) { sum += x; cnt++; }
      }
      if (cnt === 0) { out[i] = NaN; continue; }
      var mean = sum / cnt;
      var ss = 0;
      for (var j = 0; j < len; j++) {
        var x = arr[i - j];
        if (!isNaN(x)) ss += (x - mean) * (x - mean);
      }
      out[i] = population ? Math.sqrt(ss / cnt) : Math.sqrt(ss / (cnt - 1 || 1));
    }
    return out;
  }
  function arraySum(arr, len) {
    var out = new Array(arr.length);
    var sum = 0;
    for (var i = 0; i < arr.length; i++) {
      sum += isNaN(arr[i]) ? 0 : arr[i];
      if (i >= len) sum -= isNaN(arr[i - len]) ? 0 : arr[i - len];
      out[i] = i >= len - 1 ? sum : NaN;
    }
    return out;
  }
  function arrayChange(arr, len) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      out[i] = i >= len ? arr[i] - arr[i - len] : NaN;
    }
    return out;
  }
  function arrayCum(arr) {
    var out = new Array(arr.length);
    var s = 0;
    for (var i = 0; i < arr.length; i++) {
      if (!isNaN(arr[i])) s += arr[i];
      out[i] = s;
    }
    return out;
  }
  function arrayRoc(arr, len) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      var prev = i >= len ? arr[i - len] : NaN;
      out[i] = (!isNaN(prev) && prev !== 0) ? (arr[i] - prev) / prev * 100 : NaN;
    }
    return out;
  }
  function arrayRsi(src, len) {
    var chg = arrayChange(src, 1);
    var up = new Array(src.length), dn = new Array(src.length);
    for (var i = 0; i < src.length; i++) {
      up[i] = isNaN(chg[i]) ? NaN : Math.max(chg[i], 0);
      dn[i] = isNaN(chg[i]) ? NaN : Math.max(-chg[i], 0);
    }
    var ru = arrayRma(up, len), rd = arrayRma(dn, len);
    var out = new Array(src.length);
    for (var i = 0; i < src.length; i++) {
      out[i] = (rd[i] === 0) ? 100 : (ru[i] / rd[i]);
      if (!isNaN(out[i])) out[i] = 100 - 100 / (1 + out[i]);
    }
    return out;
  }
  function arrayTrueRange(bars) {
    var out = new Array(bars.length);
    for (var i = 0; i < bars.length; i++) {
      if (i === 0) { out[i] = bars[i].high - bars[i].low; continue; }
      var pc = bars[i - 1].close;
      out[i] = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - pc), Math.abs(bars[i].low - pc));
    }
    return out;
  }
  function arrayAtr(bars, len) { return arrayRma(arrayTrueRange(bars), len); }
  function arrayCross(a, b, dir) {
    var out = new Array(a.length);
    for (var i = 0; i < a.length; i++) {
      out[i] = (i >= 1 && !isNaN(a[i - 1]) && !isNaN(b[i - 1]) && !isNaN(a[i]) && !isNaN(b[i]) &&
        (dir > 0 ? (a[i - 1] < b[i - 1] && a[i] > b[i]) : (a[i - 1] > b[i - 1] && a[i] < b[i]))) ? 1 : 0;
    }
    return out;
  }
  function arrayRising(arr, len) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      var ok = true;
      if (i < len - 1) { out[i] = 0; continue; }
      for (var j = 0; j < len - 1; j++) {
        if (!(arr[i - j] > arr[i - j - 1])) { ok = false; break; }
      }
      out[i] = ok ? 1 : 0;
    }
    return out;
  }
  function arrayFalling(arr, len) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      var ok = true;
      if (i < len - 1) { out[i] = 0; continue; }
      for (var j = 0; j < len - 1; j++) {
        if (!(arr[i - j] < arr[i - j - 1])) { ok = false; break; }
      }
      out[i] = ok ? 1 : 0;
    }
    return out;
  }
  function arrayPercentrank(arr, len) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      var cnt = 0, less = 0;
      for (var j = 1; j < len; j++) {
        var x = arr[i - j];
        if (isNaN(x)) continue;
        cnt++;
        if (x <= arr[i]) less++;
      }
      out[i] = cnt === 0 ? NaN : less / cnt * 100;
    }
    return out;
  }
  function arrayCorrelation(a, b, len) {
    var out = new Array(a.length);
    for (var i = 0; i < a.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      var n = 0, sx = 0, sy = 0, sxy = 0, sx2 = 0, sy2 = 0;
      for (var j = 0; j < len; j++) {
        var x = a[i - j], y = b[i - j];
        if (isNaN(x) || isNaN(y)) continue;
        n++; sx += x; sy += y; sxy += x * y; sx2 += x * x; sy2 += y * y;
      }
      if (n < 2) { out[i] = NaN; continue; }
      var cov = sxy - sx * sy / n;
      var va = sx2 - sx * sx / n, vb = sy2 - sy * sy / n;
      out[i] = (va > 0 && vb > 0) ? cov / Math.sqrt(va * vb) : NaN;
    }
    return out;
  }
  function arrayMedian(arr, len) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      var win = [];
      for (var j = 0; j < len; j++) if (!isNaN(arr[i - j])) win.push(arr[i - j]);
      if (!win.length) { out[i] = NaN; continue; }
      win.sort(function (a, b) { return a - b; });
      var mid = Math.floor(win.length / 2);
      out[i] = win.length % 2 ? win[mid] : (win[mid - 1] + win[mid]) / 2;
    }
    return out;
  }
  function arrayLinreg(arr, len) {
    var out = new Array(arr.length);
    for (var i = 0; i < arr.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      var n = len, sx = 0, sy = 0, sxy = 0, sx2 = 0;
      for (var j = 0; j < len; j++) {
        var x = j, y = arr[i - len + 1 + j];
        if (isNaN(y)) continue;
        sx += x; sy += y; sxy += x * y; sx2 += x * x;
      }
      var meanX = sx / n, meanY = sy / n;
      var b = (sxy - n * meanX * meanY) / (sx2 - n * meanX * meanX || 1);
      var a = meanY - b * meanX;
      out[i] = a + b * (len - 1);
    }
    return out;
  }
  function arraySar(bars, start, inc, max) {
    var out = new Array(bars.length);
    var af = start, ep = bars[0].low, sarV = bars[0].high, trend = 1;
    for (var i = 1; i < bars.length; i++) {
      sarV = sarV + af * (ep - sarV);
      if (trend === 1) {
        sarV = Math.min(sarV, bars[i - 1].low, bars[i - 2] !== undefined ? bars[i - 2].low : bars[i - 1].low);
        if (bars[i].low < sarV) { trend = -1; sarV = ep; ep = bars[i].high; af = start; }
        else { ep = Math.max(ep, bars[i].high); af = Math.min(max, af + inc); }
      } else {
        sarV = Math.max(sarV, bars[i - 1].high, bars[i - 2] !== undefined ? bars[i - 2].high : bars[i - 1].high);
        if (bars[i].high > sarV) { trend = 1; sarV = ep; ep = bars[i].low; af = start; }
        else { ep = Math.min(ep, bars[i].low); af = Math.min(max, af + inc); }
      }
      out[i] = sarV;
    }
    out[0] = NaN;
    return out;
  }
  function arrayAlma(arr, len, offset, sigma) {
    var out = new Array(arr.length);
    var m = Math.floor(offset * (len - 1));
    var wSum = 0;
    var weights = [];
    for (var i = 0; i < len; i++) {
      var w = Math.exp(-((i - m) * (i - m)) / (2 * sigma * sigma));
      weights.push(w);
      wSum += w;
    }
    for (var i = 0; i < arr.length; i++) {
      if (i < len - 1) { out[i] = NaN; continue; }
      var s = 0;
      for (var j = 0; j < len; j++) s += arr[i - len + 1 + j] * weights[j];
      out[i] = s / wSum;
    }
    return out;
  }
  function arrayStoch(src, high, low, len) {
    var hh = arrayRollingExtreme(high, len, true);
    var ll = arrayRollingExtreme(low, len, false);
    var out = new Array(src.length);
    for (var i = 0; i < src.length; i++) {
      out[i] = (!isNaN(hh[i]) && !isNaN(ll[i]) && hh[i] !== ll[i]) ? (src[i] - ll[i]) / (hh[i] - ll[i]) * 100 : NaN;
    }
    return out;
  }
  function arrayTsi(src, shortLen, longLen) {
    var chg = arrayChange(src, 1);
    var abs = new Array(src.length);
    for (var i = 0; i < src.length; i++) abs[i] = Math.abs(chg[i]);
    var e1 = arrayEma(chg, shortLen), e2 = arrayEma(e1, longLen);
    var a1 = arrayEma(abs, shortLen), a2 = arrayEma(a1, longLen);
    var out = new Array(src.length);
    for (var i = 0; i < src.length; i++) out[i] = a2[i] !== 0 ? e2[i] / a2[i] * 100 : NaN;
    return out;
  }
  function arrayMacd(src, fast, slow, sig) {
    var f = arrayEma(src, fast), s = arrayEma(src, slow);
    var macd = new Array(src.length);
    for (var i = 0; i < src.length; i++) macd[i] = f[i] - s[i];
    var signal = arrayEma(macd, sig);
    var hist = new Array(src.length);
    for (var i = 0; i < src.length; i++) hist[i] = macd[i] - signal[i];
    return [macd, signal, hist];
  }
  function arrayVwap(src, bars) {
    var cum = 0, cumV = 0;
    var out = new Array(bars.length);
    for (var i = 0; i < bars.length; i++) {
      cumV += bars[i].volume || 0;
      cum += (src[i] || 0) * (bars[i].volume || 0);
      out[i] = cumV !== 0 ? cum / cumV : NaN;
    }
    return out;
  }

  function ArrayBackend(bars, inputValues, opts) {
    this.bars = bars || [];
    this.n = this.bars.length;
    this.inputs = inputValues || {};
    this.opts = opts || {};
    this.isArray = true;
    this.mode = "array";
    this._inputIndex = 0;
    this._plots = {};        // title -> array
    this._plotOrder = [];
    this._markers = [];      // {i, kind, side, text, color}
    this._orders = [];       // 待执行订单
    this._entries = {};      // id -> {side, qty, entryIdx, entryPrice}
    this._exitOrders = [];   // {entryId, limit, stop, profit, loss, when}
    this._closedTrades = [];
    this._position = 0;      // 正=多 负=空
    this._avgPrice = 0;
    this._equity = new Array(this.n);
    this._positionSeries = new Array(this.n);
    this._avgSeries = new Array(this.n);
    this._capital = (opts.initialCapital !== undefined ? opts.initialCapital : 10000);
    this._commissionValue = (opts.commissionValue !== undefined ? opts.commissionValue : 0);
    this._commissionType = opts.commissionType || "percent";
    this._pyramiding = opts.pyramiding || 0;
    this._defaultQty = opts.defaultQtyValue !== undefined ? opts.defaultQtyValue : 1;
    this._processOnClose = !!opts.processOrdersOnClose;
    this._entryCount = 0;
  }
  ArrayBackend.prototype.seriesNew = function (v) { return new Array(this.n); };
  ArrayBackend.prototype.seriesGet = function (s, n) { return s[this.env.i - (n || 0)]; };
  ArrayBackend.prototype.seriesSet = function (s, v) { s[this.env.i] = v; };
  ArrayBackend.prototype.seriesNa = function (s) { return isNaN(s[this.env.i]); };
  ArrayBackend.prototype.tupleValues = function (arr) { return arr; };
  ArrayBackend.prototype.isSeriesVal2 = function (v) { return Array.isArray(v); };
  ArrayBackend.prototype.warn = function (msg) { if (this._warnings) this._warnings.push(msg); };
  ArrayBackend.prototype.builtinValue = function (name) {
    var bars = this.bars, i = this.env.i;
    switch (name) {
      case "open": return this._col("open");
      case "high": return this._col("high");
      case "low": return this._col("low");
      case "close": return this._col("close");
      case "volume": return this._col("volume");
      case "hl2": return this._arr(function (k) { return (bars[k].high + bars[k].low) / 2; });
      case "hlc3": return this._arr(function (k) { return (bars[k].high + bars[k].low + bars[k].close) / 3; });
      case "ohlc4": return this._arr(function (k) { return (bars[k].open + bars[k].high + bars[k].low + bars[k].close) / 4; });
      case "hlcc4": return this._arr(function (k) { return (bars[k].high + bars[k].low + bars[k].close * 2) / 4; });
      case "bar_index": return this._arr(function (k) { return k; });
      case "time": return this._arr(function (k) { return bars[k].time; });
      case "year": return this._arr(function (k) { return new Date(bars[k].time).getUTCFullYear(); });
      case "month": return this._arr(function (k) { return new Date(bars[k].time).getUTCMonth() + 1; });
      case "dayofmonth": return this._arr(function (k) { return new Date(bars[k].time).getUTCDate(); });
      case "hour": return this._arr(function (k) { return new Date(bars[k].time).getUTCHours(); });
      case "minute": return this._arr(function (k) { return new Date(bars[k].time).getUTCMinutes(); });
      case "second": return this._arr(function (k) { return new Date(bars[k].time).getUTCSeconds(); });
      case "weekday": return this._arr(function (k) { return new Date(bars[k].time).getUTCDay() + 1; });
      case "dayofweek": return this._arr(function (k) { return new Date(bars[k].time).getUTCDay(); });
      case "time_close": return this._arr(function (k) { return bars[k].time; });
      case "timenow": return Date.now();
      case "weekofyear": return this._arr(function (k) {
        var d = new Date(bars[k].time);
        var start = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
        return Math.ceil(((d - start) / 86400000 + start.getUTCDay() + 1) / 7);
      });
      case "tickerid": return this.opts.tickerid || "US.SPY";
      case "plot": return this.namespace("plot");
      case "shape": return this.namespace("shape");
      case "location": return this.namespace("location");
      case "size": return this.namespace("size");
      case "display": return this.namespace("display");
      case "format": return this.namespace("format");
            case "xloc": return { __pineNamespace: true, bar_index: "xloc.bar_index", bar_time: "xloc.bar_time" };
      case "yloc": return { __pineNamespace: true, price: "yloc.price", abovebar: "yloc.abovebar", belowbar: "yloc.belowbar" };
default: return this.namespace(name);
    }
  };
  ArrayBackend.prototype._col = function (f) {
    if (!this._cols) this._cols = {};
    if (!this._cols[f]) {
      var bars = this.bars, out = new Array(this.n);
      for (var i = 0; i < this.n; i++) out[i] = bars[i][f];
      this._cols[f] = out;
    }
    return this._cols[f];
  };
  ArrayBackend.prototype._arr = function (fn) {
    if (!this._arrCache) this._arrCache = {};
    var key = fn.toString();
    if (!this._arrCache[key]) {
      var out = new Array(this.n);
      for (var i = 0; i < this.n; i++) out[i] = fn(i);
      this._arrCache[key] = out;
    }
    return this._arrCache[key];
  };
  ArrayBackend.prototype.namespace = function (name) {
    var self = this;
    function P(fn) {
      return function (args, named) { return fn.call(self, args || [], named || {}); };
    }
    function S(fn) {
      return function (args) { return fn.call(self, args || []); };
    }
    function src0(v) { return Array.isArray(v) ? v : self._const(v); }
    function num0(v) { return self.num0(v); }
    var ns = { __pineNamespace: true };
    if (name === "array") return makeArrayNamespace(function (v) { return self.num0(v); });
    if (name === "line") return makeLineNamespace(function (v) { return self.num0(v); });
    if (name === "label") return makeLabelNamespace(function (v) { return self.num0(v); });
    if (name === "box") return makeBoxNamespace(function (v) { return self.num0(v); });
    if (name === "table" || name === "linefill") {
      return { __pineNamespace: true, new: function () { return {}; }, delete: function () {}, cell: function () {} };
    }
    if (name === "ta") {
      ns.sma = P(function (a) { return arraySma(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.ema = P(function (a) { return arrayEma(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.rma = P(function (a) { return arrayRma(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.wma = P(function (a) { return arrayWma(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.vwma = P(function (a) {
        var src = src0(a[0]), len = Math.round(num0(a[1])) || 1;
        var pv = new Array(self.n), vv = new Array(self.n);
        for (var i = 0; i < self.n; i++) { pv[i] = src[i] * self.bars[i].volume; vv[i] = self.bars[i].volume; }
        var s1 = arraySma(pv, len), s2 = arraySma(vv, len);
        var out = new Array(self.n);
        for (var i = 0; i < self.n; i++) out[i] = s2[i] ? s1[i] / s2[i] : NaN;
        return out;
      });
      ns.swma = P(function (a) {
        var src = src0(a[0]), out = new Array(self.n);
        for (var i = 0; i < self.n; i++) {
          out[i] = (i >= 3) ? (src[i] + 2 * src[i - 1] + 2 * src[i - 2] + src[i - 3]) / 6 : NaN;
        }
        return out;
      });
      ns.change = P(function (a) {
        var src = src0(a[0]);
        return arrayChange(src, a.length > 1 ? (Math.round(num0(a[1])) || 1) : 1);
      });
      ns.cum = P(function (a) { return arrayCum(src0(a[0])); });
      ns.correlation = P(function (a) { return arrayCorrelation(src0(a[0]), src0(a[1]), Math.round(num0(a[2])) || 1); });
      ns.highest = P(function (a) { return arrayRollingExtreme(src0(a[0]), Math.round(num0(a[1])) || 1, true); });
      ns.lowest = P(function (a) { return arrayRollingExtreme(src0(a[0]), Math.round(num0(a[1])) || 1, false); });
      ns.highestbars = P(function (a) {
        var src = src0(a[0]), len = Math.round(num0(a[1])) || 1, out = new Array(self.n);
        for (var i = 0; i < self.n; i++) {
          if (i < len - 1) { out[i] = NaN; continue; }
          var best = -Infinity, bi = 0;
          for (var j = 0; j < len; j++) if (src[i - j] > best) { best = src[i - j]; bi = j; }
          out[i] = -bi;
        }
        return out;
      });
      ns.lowestbars = P(function (a) {
        var src = src0(a[0]), len = Math.round(num0(a[1])) || 1, out = new Array(self.n);
        for (var i = 0; i < self.n; i++) {
          if (i < len - 1) { out[i] = NaN; continue; }
          var best = Infinity, bi = 0;
          for (var j = 0; j < len; j++) if (src[i - j] < best) { best = src[i - j]; bi = j; }
          out[i] = -bi;
        }
        return out;
      });
      ns.stdev = P(function (a) { return arrayStdev(src0(a[0]), Math.round(num0(a[1])) || 1, false); });
      ns.dev = P(function (a) { return arrayStdev(src0(a[0]), Math.round(num0(a[1])) || 1, false); });
      ns.variance = P(function (a) {
        var sd = arrayStdev(src0(a[0]), Math.round(num0(a[1])) || 1, false);
        var out = new Array(self.n);
        for (var i = 0; i < self.n; i++) out[i] = isNaN(sd[i]) ? NaN : sd[i] * sd[i];
        return out;
      });
      ns.roc = P(function (a) { return arrayRoc(src0(a[0]), a.length > 1 ? (Math.round(num0(a[1])) || 1) : 1); });
      ns.percentrank = P(function (a) { return arrayPercentrank(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.rising = P(function (a) { return arrayRising(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.falling = P(function (a) { return arrayFalling(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.cross = P(function (a) { return arrayCross(src0(a[0]), src0(a[1]), 1); });
      ns.crossover = P(function (a) { return arrayCross(src0(a[0]), src0(a[1]), 1); });
      ns.crossunder = P(function (a) { return arrayCross(src0(a[0]), src0(a[1]), -1); });
      ns.rsi = P(function (a) { return arrayRsi(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.atr = P(function (a) { return arrayAtr(self.bars, Math.round(num0(a[0])) || 1); });
      ns.pivothigh = P(function (a) {
        var src = src0(a[0]);
        var l = Math.max(1, Math.round(num0(a[1])) || 0);
        var i = self.env ? self.env.i : self.n - 1;
        var v0 = src[i];
        for (var k = Math.max(0, i - l); k < i; k++) if (!(src[k] <= v0)) return self._const(NaN);
        return self._const(v0);
      });
      ns.pivotlow = P(function (a) {
        var src = src0(a[0]);
        var l = Math.max(1, Math.round(num0(a[1])) || 0);
        var i = self.env ? self.env.i : self.n - 1;
        var v0 = src[i];
        for (var k = Math.max(0, i - l); k < i; k++) if (!(src[k] >= v0)) return self._const(NaN);
        return self._const(v0);
      });
      ns.tr = P(function (a) { return arrayTrueRange(self.bars); });
      ns.sum = P(function (a) { return arraySum(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.linreg = P(function (a) { return arrayLinreg(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.sar = P(function (a) {
        return arraySar(self.bars, num0(a[0]), num0(a[1]), num0(a[2]));
      });
      ns.alma = P(function (a) { return arrayAlma(src0(a[0]), Math.round(num0(a[1])) || 1, num0(a[2]) || 0.85, num0(a[3]) || 6); });
      ns.stoch = P(function (a) { return arrayStoch(src0(a[0]), src0(a[1]), src0(a[2]), Math.round(num0(a[3])) || 1); });
      ns.tsi = P(function (a) { return arrayTsi(src0(a[0]), Math.round(num0(a[1])) || 1, Math.round(num0(a[2])) || 1); });
      ns.median = P(function (a) { return arrayMedian(src0(a[0]), Math.round(num0(a[1])) || 1); });
      ns.range = P(function (a) {
        var src = src0(a[0]);
        return arrayChange(src, a.length > 1 ? (Math.round(num0(a[1])) || 1) : 1);
      });
      ns.momentum = P(function (a) { return arrayChange(src0(a[0]), 1); });
      ns.macd = P(function (a) { return arrayMacd(src0(a[0]), Math.round(num0(a[1])) || 12, Math.round(num0(a[2])) || 26, Math.round(num0(a[3])) || 9); });
      ns.vwap = P(function (a) { return arrayVwap(src0(a[0]), self.bars); });
      ns.bb = P(function (a) {
        var src = src0(a[0]), len = Math.round(num0(a[1])) || 20, mult = num0(a[2]) || 2;
        var mid = arraySma(src, len), sd = arrayStdev(src, len, false);
        var up = new Array(self.n), low = new Array(self.n);
        for (var i = 0; i < self.n; i++) { up[i] = mid[i] + mult * sd[i]; low[i] = mid[i] - mult * sd[i]; }
        return [mid, up, low];
      });
      ns.bbw = P(function (a) {
        var src = src0(a[0]), len = Math.round(num0(a[1])) || 20, mult = num0(a[2]) || 2;
        var mid = arraySma(src, len), sd = arrayStdev(src, len, false);
        var out = new Array(self.n);
        for (var i = 0; i < self.n; i++) out[i] = mid[i] ? 2 * mult * sd[i] / mid[i] : NaN;
        return out;
      });
      ns.valuewhen = P(function (a) {
        var cond = src0(a[0]), src = src0(a[1]), occ = Math.round(num0(a[2])) || 1;
        var out = new Array(self.n), found = [];
        for (var i = 0; i < self.n; i++) {
          if (cond[i]) found.push(src[i]);
          var idx = found.length - 1 - occ;
          out[i] = idx >= 0 ? found[idx] : NaN;
        }
        return out;
      });
      ns.supertrend = P(function (a) {
        var factor = num0(a[0]) || 3, len = Math.round(num0(a[1])) || 10;
        var atr = arrayAtr(self.bars, len), closeArr = self._col("close");
        var up = new Array(self.n), dn = new Array(self.n), trend = new Array(self.n), dir = new Array(self.n);
        for (var i = 0; i < self.n; i++) {
          var hl = (self.bars[i].high + self.bars[i].low) / 2;
          up[i] = hl - factor * atr[i];
          dn[i] = hl + factor * atr[i];
          if (i === 0) { trend[i] = up[i]; dir[i] = 1; continue; }
          up[i] = (up[i] < up[i - 1] || closeArr[i - 1] > up[i - 1]) ? up[i] : up[i - 1];
          dn[i] = (dn[i] > dn[i - 1] || closeArr[i - 1] < dn[i - 1]) ? dn[i] : dn[i - 1];
          if (dir[i - 1] === 1) trend[i] = closeArr[i] > up[i] ? up[i] : dn[i];
          else trend[i] = closeArr[i] < dn[i] ? dn[i] : up[i];
          dir[i] = trend[i] === up[i] ? 1 : -1;
        }
        return [trend, dir];
      });
      ns.obv = P(function (a) {
        var out = new Array(self.n), acc = 0;
        for (var i = 0; i < self.n; i++) {
          var c = self.bars[i].close, pc = i > 0 ? self.bars[i - 1].close : c;
          if (c > pc) acc += self.bars[i].volume; else if (c < pc) acc -= self.bars[i].volume;
          out[i] = acc;
        }
        return out;
      });
      ns.ad = P(function (a) {
        var out = new Array(self.n), acc = 0;
        for (var i = 0; i < self.n; i++) {
          var h = self.bars[i].high, l = self.bars[i].low, c = self.bars[i].close, v = self.bars[i].volume;
          acc += (h - l) ? ((c - l) - (h - c)) / (h - l) * v : 0;
          out[i] = acc;
        }
        return out;
      });
      ns.adosc = P(function (a) {
        var shortLen = Math.round(num0(a[0])) || 3, longLen = Math.round(num0(a[1])) || 10;
        var ad = new Array(self.n), acc = 0;
        for (var i = 0; i < self.n; i++) {
          var h = self.bars[i].high, l = self.bars[i].low, c = self.bars[i].close, v = self.bars[i].volume;
          acc += (h - l) ? ((c - l) - (h - c)) / (h - l) * v : 0;
          ad[i] = acc;
        }
        var s2 = arrayEma(ad, shortLen), l2 = arrayEma(ad, longLen);
        var out = new Array(self.n);
        for (var i = 0; i < self.n; i++) out[i] = s2[i] - l2[i];
        return out;
      });
      return ns;
    }
    if (name === "math") {
      var MATH_FNS = ["max", "min", "abs", "sqrt", "pow", "exp", "log", "log10", "sign", "floor", "ceil", "round", "sin", "cos", "tan", "atan", "acos", "asin", "atan2"];
      MATH_FNS.forEach(function (fn) {
        ns[fn] = P(function (a) {
          var anyArr = a.some(function (x) { return Array.isArray(x); });
          if (!anyArr) {
            var nums = a.map(function (x) { return num0(x); });
            if (fn === "max") return Math.max.apply(null, nums);
            if (fn === "min") return Math.min.apply(null, nums);
            if (fn === "pow") return Math.pow(nums[0], nums[1]);
            if (fn === "atan") return Math.atan(nums[0]);
            return Math[fn].apply(null, nums);
          }
          var out = new Array(self.n);
          for (var i = 0; i < self.n; i++) {
            var vals = a.map(function (x) { return Array.isArray(x) ? x[i] : num0(x); });
            var v;
            if (fn === "max") v = Math.max.apply(null, vals);
            else if (fn === "min") v = Math.min.apply(null, vals);
            else if (fn === "pow") v = Math.pow(vals[0], vals[1]);
            else if (fn === "atan") v = Math.atan(vals[0]);
            else v = Math[fn](vals[0]);
            out[i] = v;
          }
          return out;
        });
      });
      ns.negative = P(function (a) {
        var src = src0(a[0]), out = new Array(self.n);
        for (var i = 0; i < self.n; i++) out[i] = -src[i];
        return out;
      });
      ns.pi = Math.PI;
      ns.sum = P(function (a) {
        var src = src0(a[0]);
        var len = Math.max(1, Math.round(num0(a[1])) || 1);
        var out = new Array(self.n);
        for (var i = 0; i < self.n; i++) {
          var s = 0, c = 0;
          for (var k = 0; k < len; k++) {
            var v = src[i - k];
            if (v !== undefined && !isNaN(v)) { s += v; c++; }
          }
          out[i] = c ? s : NaN;
        }
        return out;
      });
      ns.random = P(function (a) {
        var lo = a.length > 0 ? num0(a[0]) : 0;
        var hi = a.length > 1 ? num0(a[1]) : 1;
        return lo + Math.random() * (hi - lo);
      });
      return ns;
    }
    if (name === "color") {
      var c = buildColorObject();
      c.__pineNamespace = true;
      return c;
    }
    if (name === "barstate") {
      return {
        __pineNamespace: true,
        islast: this.env.i === this.n - 1,
        isconfirmed: true,
        isnew: true,
        isfirst: this.env.i === 0,
        istimeout: false
      };
    }
    if (name === "syminfo") {
      var ticker = this.opts.tickerid || "US.SPY";
      var base = String(ticker).indexOf(":") >= 0 ? String(ticker).split(":")[1] : String(ticker).split(".")[0] || ticker;
      return {
        __pineNamespace: true,
        ticker: ticker, tickersymbol: ticker, tickerid: ticker,
        currency: this.opts.currency || "", basecurrency: this.opts.basecurrency || base,
        description: this.opts.description || ticker, mintick: NaN, pointvalue: NaN,
        prec: 2, pricescale: 100, session: "24x7", timezone: "UTC",
        type: this.opts.type || "", isheikinashi: false, root: (String(ticker).split(".")[0] || ticker)
      };
    }
    if (name === "strategy") {
      var ns = {
        long: 1, short: -1,
        fixed: "strategy.fixed", cash: "strategy.cash", percent_of_equity: "strategy.percent_of_equity",
        commission_percent: "strategy.commission.percent", commission_fixed: "strategy.commission.fixed",
        commission: { __pineNamespace: true, percent: "strategy.commission.percent", fixed: "strategy.commission.fixed" },
        entry: P(function (a, named) { return self.strategyEntry(a, named); }),
        exit: P(function (a, named) { return self.strategyExit(a, named); }),
        close: P(function (a, named) { return self.strategyClose(a, named); }),
        cancel: P(function (a, named) { return self.strategyCancel(a, named); }),
        order: P(function (a, named) { return self.strategyEntry(a, named); }),
        position_size: this._positionSeries,
        position_avg_price: this._avgSeries,
        equity: this._equity,
        initial_capital: this._capital,
        openprofit: this._equity
      };
      function strategyDeclFn(args, named) { return null; }
      Object.keys(ns).forEach(function (k) { strategyDeclFn[k] = ns[k]; });
      strategyDeclFn.__pineNamespace = true;
      return strategyDeclFn;
    }
    if (name === "input") {
      var inp = { __pineNamespace: true };
      var self2 = this;
      inp.int = P(function (a) { return self2.inputValue(a, "integer"); });
      inp.float = P(function (a) { return self2.inputValue(a, "float"); });
      inp.bool = P(function (a) { return self2.inputValue(a, "bool"); });
      inp.string = P(function (a) { return self2.inputValue(a, "text"); });
      inp.symbol = P(function (a) { return self2.inputValue(a, "symbol"); });
      inp.color = P(function (a) { return self2.inputValue(a, "color"); });
      inp.timeframe = P(function (a) { return String(self2.inputValue(a, "text") || "D"); });
      inp.session = P(function (a) { return String(self2.inputValue(a, "text") || ""); });
      inp.source = P(function (a) {
        var srcName = self2.inputValue(a, "source");
        if (srcName === "close") return self._col("close");
        if (srcName === "open") return self._col("open");
        if (srcName === "high") return self._col("high");
        if (srcName === "low") return self._col("low");
        if (srcName === "hl2") return self._arr(function (k) { return (self.bars[k].high + self.bars[k].low) / 2; });
        if (srcName === "hlc3") return self._arr(function (k) { return (self.bars[k].high + self.bars[k].low + self.bars[k].close) / 3; });
        if (srcName === "ohlc4") return self._arr(function (k) { return (self.bars[k].open + self.bars[k].high + self.bars[k].low + self.bars[k].close) / 4; });
        return self._col("close");
      });
      return inp;
    }
    if (name === "str") return makeStrNamespace(self);
    if (name === "text") {
      return { __pineNamespace: true, align_left: "text.align_left", align_right: "text.align_right", align_center: "text.align_center" };
    }
    if (name === "timeframe") return makeTimeframeNamespace({ symbol: { period: "D" } }, function (v) { return self.num0(v); });
    if (name === "barmerge") {
      return { __pineNamespace: true, gaps_on: "barmerge.gaps_on", gaps_off: "barmerge.gaps_off", lookahead_on: "barmerge.lookahead_on", lookahead_off: "barmerge.lookahead_off" };
    }

    if (name === "shape") {
      return {
        __pineNamespace: true,
        triangleup: "triangleup", triangledown: "triangledown", xcross: "xcross", circle: "circle",
        square: "square", diamond: "diamond", labelup: "labelup", labeldown: "labeldown",
        arrowup: "arrowup", arrowdown: "arrowdown", cross: "cross", flag: "flag"
      };
    }
    if (name === "location") {
      return {
        __pineNamespace: true,
        abovebar: "abovebar", belowbar: "belowbar", absolute: "absolute", top: "top", bottom: "bottom",
        left: "left", right: "right"
      };
    }
    if (name === "size") {
      return { __pineNamespace: true, tiny: "tiny", small: "small", normal: "normal", large: "large", huge: "huge", auto: "auto" };
    }
    if (name === "display") {
      return { __pineNamespace: true, none: "display.none", all: "display.all", price_scale: "display.price_scale", status_line: "display.status_line" };
    }
    if (name === "format") {
      return { __pineNamespace: true, price: "price", volume: "volume", percent: "percent" };
    }
    if (name === "plot") {
      var plotFn = self.builtinFn("plot");
      var styleMap2 = {
        style_line: "plot.style_line", style_histogram: "plot.style_histogram", style_cross: "plot.style_cross",
        style_area: "plot.style_area", style_columns: "plot.style_columns", style_circles: "plot.style_circles",
        style_stepline: "plot.style_stepline", style_linebr: "plot.style_linebr", style_areabr: "plot.style_areabr"
      };
      Object.keys(styleMap2).forEach(function (k) { plotFn[k] = styleMap2[k]; });
      plotFn.__pineNamespace = true;
      return plotFn;
    }
    if (name === "request") {
      return {
        __pineNamespace: true,
        security: P(function (a) { return self.requestSecurity(a); }),
        financial: P(function (a) { return self.requestSecurity(a); })
      };
    }
    return ns;
  };
  ArrayBackend.prototype.requestSecurity = function (args) {
    var expr = args && args.length > 2 ? args[2] : undefined;
    if (Array.isArray(expr)) return expr;
    return this._const(expr);
  };
  ArrayBackend.prototype._const = function (v) {
    if (!this._consts) this._consts = {};
    var key = String(v);
    if (!this._consts[key]) {
      var out = new Array(this.n);
      for (var i = 0; i < this.n; i++) out[i] = isNum(v) ? v : NaN;
      this._consts[key] = out;
    }
    return this._consts[key];
  };
  ArrayBackend.prototype.inputValue = function (a, type) {
    var def = a[0];
    var id = this._inputIndex++;
    if (this.inputs && this.inputs["in_" + id] !== undefined) return this.inputs["in_" + id];
    return def;
  };
  ArrayBackend.prototype.builtinFn = function (name) {
    var self = this;
    switch (name) {
      case "plot": {
        return function (args, named) {
          var title = named.title !== undefined ? String(named.title) : "Plot";
          if (self._plots[title] === undefined) { self._plots[title] = new Array(self.n); self._plotOrder.push(title); }
          var v = args[0];
          self._plots[title][self.env.i] = Array.isArray(v) ? v[self.env.i] : (isNum(v) ? v : NaN);
          return { id: "", title: title };
        };
      }
      case "hline": {
        return function (args) { return { id: "" }; };
      }
      case "fill": return function () { return null; };
      case "plotshape": {
        return function (args, named) {
          var cond = args[0];
          var on = Array.isArray(cond) ? cond[self.env.i] : (isNum(cond) ? cond : 0);
          if (on) {
            var style = named.style !== undefined ? String(named.style) : "shape.triangleup";
            self._markers.push({
              i: self.env.i, kind: "shape", style: style,
              location: named.location !== undefined ? String(named.location) : "",
              color: named.color !== undefined ? String(named.color) : "#2962ff",
              text: named.text !== undefined ? String(named.text) : "",
              size: named.size !== undefined ? String(named.size) : "small",
              offset: named.offset !== undefined ? self.num(named.offset) : 0
            });
          }
          return null;
        };
      }
      case "plotchar":
      case "plotarrow": {
        return function (args, named) {
          var cond = args[0];
          var on = Array.isArray(cond) ? cond[self.env.i] : (isNum(cond) ? cond : 0);
          if (on) {
            self._markers.push({
              i: self.env.i, kind: name === "plotarrow" ? "arrow" : "char",
              style: named.style !== undefined ? String(named.style) : "",
              location: named.location !== undefined ? String(named.location) : "",
              color: named.color !== undefined ? String(named.color) : "#2962ff",
              text: (named.text !== undefined ? String(named.text) : "") + (named.char !== undefined ? String(named.char) : ""),
              size: named.size !== undefined ? String(named.size) : "small",
              offset: named.offset !== undefined ? self.num(named.offset) : 0
            });
          }
          return null;
        };
      }
      case "bgcolor": return function () { return null; };
      case "barcolor": return function () { return null; };
      case "alertcondition": return function () { return null; };
      case "indicator": return function () { return null; };
      case "strategyDecl": return function () { return null; };
      case "na": return function (args) {
        var v = args[0];
        if (Array.isArray(v)) return v[self.env.i] === undefined || isNaN(v[self.env.i]) ? true : false;
        return v === undefined || v === null || (isNum(v) && isNaN(v));
      };
      case "nz": return function (args) {
        var v = args[0], fb = args[1];
        var n = Array.isArray(v) ? v[self.env.i] : (isNum(v) ? v : NaN);
        return isNaN(n) ? (fb !== undefined ? (Array.isArray(fb) ? fb[self.env.i] : fb) : 0) : n;
      };
      case "fixnan": return function (args) {
        var v = args[0], fb = args[1];
        var n = Array.isArray(v) ? v[self.env.i] : (isNum(v) ? v : NaN);
        return isNaN(n) ? (fb !== undefined ? (Array.isArray(fb) ? fb[self.env.i] : fb) : 0) : n;
      };
      case "tostring": return function (args) { return self.tostring(args); };
      case "crossover": return function (args) { return arrayCross(self.src(args[0]), self.src(args[1]), 1); };
      case "crossunder": return function (args) { return arrayCross(self.src(args[0]), self.src(args[1]), -1); };
      case "max": return function (args) {
        var anyArr = args.some(function (x) { return Array.isArray(x); });
        if (!anyArr) return Math.max.apply(null, args.map(function (x) { return isNum(x) ? x : NaN; }));
        var out = new Array(self.n);
        for (var i = 0; i < self.n; i++) out[i] = Math.max.apply(null, args.map(function (x) { return Array.isArray(x) ? x[i] : x; }));
        return out;
      };
      case "min": return function (args) {
        var anyArr = args.some(function (x) { return Array.isArray(x); });
        if (!anyArr) return Math.min.apply(null, args.map(function (x) { return isNum(x) ? x : NaN; }));
        var out = new Array(self.n);
        for (var i = 0; i < self.n; i++) out[i] = Math.min.apply(null, args.map(function (x) { return Array.isArray(x) ? x[i] : x; }));
        return out;
      };
      case "abs": case "sqrt": case "exp": case "log": case "log10": case "sign":
      case "floor": case "ceil": case "round": case "sin": case "cos": case "tan": case "atan": {
        var fname = name;
        return function (args) {
          var v = args[0];
          var anyArr = Array.isArray(v);
          function one(n) {
            switch (fname) {
              case "abs": return Math.abs(n);
              case "sqrt": return Math.sqrt(n);
              case "exp": return Math.exp(n);
              case "log": return Math.log(n);
              case "log10": return Math.log10 ? Math.log10(n) : Math.log(n) / Math.LN10;
              case "sign": return isNaN(n) ? NaN : (n > 0 ? 1 : n < 0 ? -1 : 0);
              case "floor": return Math.floor(n);
              case "ceil": return Math.ceil(n);
              case "round": return Math.round(n);
              case "sin": return Math.sin(n);
              case "cos": return Math.cos(n);
              case "tan": return Math.tan(n);
              case "atan": return Math.atan(n);
            }
          }
          if (!anyArr) return one(isNum(v) ? v : NaN);
          var out = new Array(self.n);
          for (var i = 0; i < self.n; i++) out[i] = one(v[i]);
          return out;
        };
      }
      default:
        throw PineError("未知内建函数 '" + name + "'");
    }
  };
  ArrayBackend.prototype.src = function (v) { return Array.isArray(v) ? v : this._const(v); };
  ArrayBackend.prototype.num = function (v) {
    if (Array.isArray(v)) return v[this.env.i];
    if (isNum(v)) return v;
    if (isBool(v)) return v ? 1 : 0;
    return NaN;
  };
  ArrayBackend.prototype.num0 = function (v) {
    if (Array.isArray(v)) return v[this.env.i];
    if (isNum(v)) return v;
    if (isBool(v)) return v ? 1 : 0;
    return NaN;
  };
  ArrayBackend.prototype.tostring = function (args) {
    var v = args[0];
    if (args.length > 1) {
      var fmt = String(args[1]);
      var n = this.num(v);
      var m = /\.(\d+)[fF]/.exec(fmt);
      if (m) return n.toFixed(parseInt(m[1], 10));
      return String(Math.round(n));
    }
    return String(Array.isArray(v) ? v[this.env.i] : v);
  };

  // ---------------- 策略订单模拟（下一根开盘成交） ----------------

  ArrayBackend.prototype.orderQty = function (qtyArg) {
    var q = qtyArg !== undefined ? this.num(qtyArg) : NaN;
    return (isNum(q) && !isNaN(q)) ? q : this._defaultQty;
  };
  ArrayBackend.prototype.commission = function (qty, price) {
    if (this._commissionValue === 0) return 0;
    if (this._commissionType === "percent") return Math.abs(qty) * price * this._commissionValue / 100;
    return Math.abs(qty) * this._commissionValue;
  };
  ArrayBackend.prototype.strategyEntry = function (a, named) {
    var id = String(a[0] || "entry");
    var side = this.num(a[1] !== undefined ? a[1] : 1) >= 0 ? 1 : -1;
    var when = named.when !== undefined ? !!this.num(named.when) : true;
    var qty = this.orderQty(a[2]);
    if (!when) return 0;
    this._orders.push({ kind: "entry", id: id, side: side, qty: qty, bar: this.env.i, limit: named.limit, stop: named.stop, comment: named.comment });
    return 0;
  };
  ArrayBackend.prototype.strategyExit = function (a, named) {
    var entryId = String(a[1] !== undefined ? a[1] : a[0] || "entry");
    var when = named.when !== undefined ? !!this.num(named.when) : true;
    if (!when) return 0;
    this._exitOrders.push({
      entryId: entryId,
      limit: named.limit !== undefined ? this.num(named.limit) : undefined,
      stop: named.stop !== undefined ? this.num(named.stop) : undefined,
      profit: named.profit !== undefined ? this.num(named.profit) : undefined,
      loss: named.loss !== undefined ? this.num(named.loss) : undefined,
      bar: this.env.i,
      comment: named.comment,
      id: String(a[0] || "exit")
    });
    return 0;
  };
  ArrayBackend.prototype.strategyClose = function (a, named) {
    var when = named.when !== undefined ? !!this.num(named.when) : true;
    if (!when) return 0;
    this._orders.push({ kind: "close", id: String(a[0] || "close"), bar: this.env.i, comment: named.comment });
    return 0;
  };
  ArrayBackend.prototype.strategyCancel = function (a, named) {
    var id = String(a[0] || "");
    var when = named.when !== undefined ? !!this.num(named.when) : true;
    if (!when) return 0;
    this._orders = this._orders.filter(function (o) { return o.id !== id; });
    this._exitOrders = this._exitOrders.filter(function (o) { return o.entryId !== id && o.id !== id; });
    return 0;
  };
  ArrayBackend.prototype.executeOrders = function (barIdx) {
    var self = this;
    var bar = this.bars[barIdx];
    var executed = [];
    // 先执行退出单（限价/止损/盈亏）
    var exits = this._exitOrders.slice();
    this._exitOrders = [];
    for (var k = 0; k < exits.length; k++) {
      var ex = exits[k];
      var pos = this._position;
      if (pos === 0) continue;
      var side = pos > 0 ? 1 : -1;
      var fillPrice = null;
      if (ex.stop !== undefined && ex.stop !== null) {
        if (side === 1 && bar.low <= ex.stop) fillPrice = Math.min(ex.stop, bar.open);
        if (side === -1 && bar.high >= ex.stop) fillPrice = Math.max(ex.stop, bar.open);
      }
      if (fillPrice === null && ex.limit !== undefined && ex.limit !== null) {
        if (side === 1 && bar.high >= ex.limit) fillPrice = Math.max(ex.limit, bar.open);
        if (side === -1 && bar.low <= ex.limit) fillPrice = Math.min(ex.limit, bar.open);
      }
      if (fillPrice === null && ex.profit !== undefined && ex.profit !== null) {
        var target = side === 1 ? this._avgPrice * (1 + ex.profit / 100) : this._avgPrice * (1 - ex.profit / 100);
        if (side === 1 && bar.high >= target) fillPrice = target;
        if (side === -1 && bar.low <= target) fillPrice = target;
      }
      if (fillPrice === null && ex.loss !== undefined && ex.loss !== null) {
        var stopLvl = side === 1 ? this._avgPrice * (1 - ex.loss / 100) : this._avgPrice * (1 + ex.loss / 100);
        if (side === 1 && bar.low <= stopLvl) fillPrice = stopLvl;
        if (side === -1 && bar.high >= stopLvl) fillPrice = stopLvl;
      }
      if (fillPrice !== null) {
        this.closePosition(barIdx, fillPrice, ex.comment || "exit");
        executed.push({ kind: "exit", id: ex.id, side: side, bar: barIdx });
      } else {
        this._exitOrders.push(ex);
      }
    }
    // 市价单（entry/close）在下一根开盘成交：本轮执行上根挂出的单
    var pending = this._orders.slice();
    this._orders = [];
    for (var m = 0; m < pending.length; m++) {
      var o = pending[m];
      if (o.bar >= barIdx) { this._orders.push(o); continue; } // 还没到执行时点
      if (o.kind === "close") {
        if (this._position !== 0) {
          this.closePosition(barIdx, bar.open, o.comment || "close");
          executed.push({ kind: "close", id: o.id, side: this._position > 0 ? 1 : -1, bar: barIdx });
        }
      } else if (o.kind === "entry") {
        // 与现有仓位同向时检查 pyramiding
        if (this._position !== 0 && this._position * o.side > 0) {
          if (this._entryCount >= this._pyramiding) continue;
          this.openPosition(barIdx, bar.open, o.qty, o.side, o.id);
          executed.push({ kind: "entry", id: o.id, side: o.side, bar: barIdx });
        } else if (this._position === 0) {
          this.openPosition(barIdx, bar.open, o.qty, o.side, o.id);
          executed.push({ kind: "entry", id: o.id, side: o.side, bar: barIdx });
        } else {
          // 反向：先平后开
          this.closePosition(barIdx, bar.open, "flip");
          this.openPosition(barIdx, bar.open, o.qty, o.side, o.id);
          executed.push({ kind: "entry", id: o.id, side: o.side, bar: barIdx });
        }
      }
    }
    return executed;
  };
  ArrayBackend.prototype.openPosition = function (barIdx, price, qty, side, id) {
    if (this._position === 0) {
      this._position = side * qty;
      this._avgPrice = price;
      this._entryCount = 1;
      this._lastEntryBar = barIdx;
    } else {
      var prevQty = Math.abs(this._position);
      var newQty = prevQty + qty;
      this._avgPrice = (this._avgPrice * prevQty + price * qty) / newQty;
      this._position = this._position > 0 ? newQty : -newQty;
      this._entryCount++;
      this._lastEntryBar = barIdx;
    }
    this._capital -= this.commission(qty, price);
    this._markers.push({ i: barIdx, kind: "entry", side: side, price: price, id: id });
  };
  ArrayBackend.prototype.closePosition = function (barIdx, price, reason) {
    if (this._position === 0) return;
    var qty = Math.abs(this._position);
    var side = this._position > 0 ? 1 : -1;
    var pnl = side === 1 ? (price - this._avgPrice) * qty : (this._avgPrice - price) * qty;
    this._capital += pnl - this.commission(qty, price);
    this._closedTrades.push({
      side: side, qty: qty, entryIdx: this._lastEntryBar, entryTime: this.bars[this._lastEntryBar].time,
      entryPrice: this._avgPrice, exitIdx: barIdx, exitTime: this.bars[barIdx].time,
      exitPrice: price, pnl: pnl, netPnl: pnl - this.commission(qty, price), reason: reason
    });
    this._position = 0;
    this._avgPrice = 0;
    this._entryCount = 0;
    this._markers.push({ i: barIdx, kind: "exit", side: side, price: price, reason: reason });
  };
  ArrayBackend.prototype.updateEquity = function (barIdx) {
    var bar = this.bars[barIdx];
    var mtm = this._position !== 0 ? this._position * (bar.close - this._avgPrice) : 0;
    this._equity[barIdx] = this._capital + mtm;
    this._positionSeries[barIdx] = this._position;
    this._avgSeries[barIdx] = this._position !== 0 ? this._avgPrice : NaN;
  };

  // ================================================================ 编译与构建

  // 扫描 AST：收集 line.new / label.new / box.new 调用点（按源码行号去重）
  function collectPineSites(ast) {
    var sites = { lines: {}, labels: {}, boxes: {} };
    function extractColor(node) {
      if (!node || !node.args) return null;
      for (var i = 0; i < node.args.length; i++) {
        var a = node.args[i];
        if (a && a.name === "color" && a.value && a.value.type === "Member" &&
            a.value.obj && a.value.obj.type === "Ident" && a.value.obj.name === "color" && a.value.prop) {
          if (COLOR_NAMES[a.value.prop]) return COLOR_NAMES[a.value.prop];
        }
      }
      return null;
    }
    function walk(n) {
      if (!n || typeof n !== "object") return;
      if (n.type === "Call" && n.callee && n.callee.type === "Member" &&
          n.callee.obj && n.callee.obj.type === "Ident" && n.callee.prop === "new") {
        var ns = n.callee.obj.name;
        var key = n.line || 0;
        if ((ns === "line" || ns === "label" || ns === "box") && sites[ns + "s"][key] === undefined) {
          sites[ns + "s"][key] = { line: key, color: extractColor(n) || "#2962ff" };
        }
      }
      for (var k in n) {
        var v = n[k];
        if (Array.isArray(v)) { for (var j = 0; j < v.length; j++) walk(v[j]); }
        else if (v && typeof v === "object") walk(v);
      }
    }
    walk(ast);
    return sites;
  }

  // 为 Pine 图形调用点生成静态 plot 通道（line → 折线；label → 圆点；box → 上下沿两条线）
  MetaCollector.prototype.addPineDrawingPlots = function (sites) {
    var self = this;
    var lineNos = Object.keys(sites.lines).sort(function (a, b) { return a - b; });
    var labelNos = Object.keys(sites.labels).sort(function (a, b) { return a - b; });
    var boxNos = Object.keys(sites.boxes).sort(function (a, b) { return a - b; });
    var lineMap = {}, labelMap = {}, boxMap = {};
    lineNos.forEach(function (no, k) {
      var id = "pine_line_" + k;
      var site = sites.lines[no];
      var ttl = site.title || ("Pine线" + (k + 1));
      lineMap[no] = { plot: id, title: ttl };
      // 不 push plots：图例只显示 plot() 通道（对齐官网），图形由前端 SVG 叠加层渲染
      // 官方行为：line.new/label.new/box.new 不产生图例 plot 值（仅 plot() 显示）。
      // 图形由前端 SVG 叠加层（__pineSites）渲染，隐藏这些通道避免图例出现 ∅/多余数值。
      self._styles[id] = { title: ttl, joinPoints: true, isHidden: false };
      self._defaults.styles[id] = {
        color: site.color || "#2962ff", linestyle: 0, linewidth: 2, plottype: 0,
        trackPrice: false, transparency: 0, visible: true, display: "all"
      };
    });
    labelNos.forEach(function (no, k) {
      var id = "pine_label_" + k;
      var site = sites.labels[no];
      var ttl = site.title || ("Pine标签" + (k + 1));
      labelMap[no] = { plot: id, title: ttl };
      // 不 push plots
      self._styles[id] = { title: ttl, joinPoints: false, isHidden: false };
      self._defaults.styles[id] = {
        color: site.color || "#2962ff", linestyle: 0, linewidth: 1, plottype: 5,
        trackPrice: false, transparency: 0, visible: true, display: "all"
      };
    });
    boxNos.forEach(function (no, k) {
      var site = sites.boxes[no];
      var t = "pine_box_top_" + k, b = "pine_box_bottom_" + k;
      var ttlT = site.title || ("Pine矩形上沿" + (k + 1));
      var ttlB = site.title || ("Pine矩形下沿" + (k + 1));
      boxMap[no] = { top: { plot: t, title: ttlT }, bottom: { plot: b, title: ttlB } };
      // 不 push plots
      self._styles[t] = { title: ttlT, joinPoints: true, isHidden: false };
      self._styles[b] = { title: ttlB, joinPoints: true, isHidden: false };
      [t, b].forEach(function (id) {
        self._defaults.styles[id] = {
          color: site.color || "#2962ff", linestyle: 0, linewidth: 1, plottype: 0,
          trackPrice: false, transparency: 0, visible: true, display: "all"
        };
      });
    });
    this._pineSiteMap = {
      lines: lineMap, labels: labelMap, boxes: boxMap,
      maxLines: this._maxLines, maxLabels: this._maxLabels, maxBoxes: this._maxBoxes
    };
  };

  function buildCompiled(ast, meta, src) {
    return {
      ok: true,
      title: meta._title || "未命名指标",
      shortTitle: meta._shortTitle || meta._title || "未命名指标",
      overlay: !!meta._overlay,
      format: meta._format || { type: "inherit" },
      isStrategy: !!meta._strategy,
      strategy: meta._strategy,
      inputs: meta._inputs || [],
      plots: (meta._plots || []).map(function (p) { return { id: p.id, title: p.title, type: p.type }; }),
      warnings: meta.getWarnings ? meta.getWarnings() : [],
      metainfo: meta.getStudyMetainfo(),
      ast: ast,
      src: src
    };
  }

  function PineCompiler() {}

  PineCompiler.compile = function (src) {
    // 泛型成员调用预处理：array.new<float>(…) → array.new_float(…)
    // （解析器不识别 <类型> 泛型语法，映射到命名空间已有的 new_int/new_float/... 变体）
    var cleaned = String(src || "").replace(/\.new\s*<\s*([A-Za-z_][A-Za-z0-9_]*)\s*>/g, ".new_$1");
    var r = parse(cleaned);
    if (r.error) {
      return {
        ok: false,
        error: { message: r.error.message || String(r.error), line: r.error.line || 0, col: r.error.col || 0 }
      };
    }
    var ast = r.ast;
    // 为每个 AST 节点分配稳定站点 id：解释器/后端据此取持久变量与绘图通道，
    // 变量分配不再依赖“第 N 次 new_var”，条件分支/短路都不会打乱指标状态
    assignSiteIds(ast, { n: 0 });
    // 扫描 Pine 图形调用点（line/label/box），为其生成静态 plot 通道
    var pineSites = collectPineSites(ast);
    // 用 MetaCollector 走一遍，拿到标题/输入/绘图元数据并检查语义错误
    var meta = new MetaCollector();
    // meta 阶段只做声明/元数据收集，不调用原生 PineJS Std（避免对 meta ctx 求值崩溃）
    var interp = new Interpreter(new StudyBackend(meta, { Std: {} }), ast);
    try {
      interp.runBar(0);
    } catch (e) {
      return { ok: false, error: { message: e.message || String(e), line: e.line || 0, col: e.col || 0 } };
    }
    // 必须放在 runBar 之后：indicator() 里的 max_lines_count / max_labels_count 要先被收集到
    meta.addPineDrawingPlots(pineSites);
    return buildCompiled(ast, meta, src);
  };

  PineCompiler.makeStudyScript = function (compiled, PineJS) {
    return function (ctx) {
      var meta = compiled.metainfo;
      var backend = new StudyBackend(ctx, PineJS, (meta && meta.__pineSiteMap) || null);
      if (ctx.setMetaPlots) ctx.setMetaPlots(meta.plots || []);
      var interp = new Interpreter(backend, compiled.ast);
      interp.runBar(0);
      // 该路径无 RuntimeCtx（无法写 plot 值），PineEditor 实际走 buildStudyObject
    };
  };

  // 每 bar 结束后：把活跃 Pine 图形对象光栅化为 plot 值
  function injectPineDrawings(backend, rt) {
    if (!backend || !rt || !rt._plotValues) return;
    var sites = backend._pineSites;
    var map = backend._pineSiteMap;
    if (!sites || !map) return;
    var sym = rt.symbol || (backend.ctx && backend.ctx.symbol) || {};
    var i = (typeof sym.index === "number") ? sym.index : 0;
    var low0 = NaN, high0 = NaN;
    function toNum(v) {
      if (v === null || v === undefined) return NaN;
      if (typeof v === "number") return v;
      if (typeof v.get === "function") { try { return v.get(0); } catch (e) { return NaN; } }
      return Number(v);
    }
    function coversBar(ln, idx) {
      var x1 = toNum(ln.x1), x2 = toNum(ln.x2);
      if (isNaN(x1) || isNaN(x2)) return false;
      var ex = ln.extend;
      if (ex === "extend.both") return true;
      if (ex === "extend.right") return idx >= x1;
      if (ex === "extend.left") return idx <= x2;
      return idx >= Math.min(x1, x2) && idx <= Math.max(x1, x2);
    }
    // lines
    var metaPlots = rt._metaPlots || [];
    function plotSeriesIndex(title) {
      for (var mp = 0; mp < metaPlots.length; mp++) if (metaPlots[mp].title === title) return mp;
      return -1;
    }
    for (var lineNo in map.lines) {
      var li = map.lines[lineNo];
      var arr = sites.lines[lineNo];
      var writeTitle = li && li.title;
      var y = NaN;
      if (arr && arr.length) {
        for (var j = arr.length - 1; j >= 0; j--) {
          var ln = arr[j];
          if (ln._pineDeleted) continue;
          if (!coversBar(ln, i)) continue;
          var x1 = toNum(ln.x1), x2 = toNum(ln.x2), y1 = toNum(ln.y1), y2 = toNum(ln.y2);
          if (x2 === x1 || isNaN(x2 - x1)) y = y1;
          else y = y1 + (y2 - y1) * (i - x1) / (x2 - x1);
          // 回填历史：把 [x1, i-1] 区间的值写入 plot series，使已画出的线在图上持续可见
          var psIdx = plotSeriesIndex(writeTitle);
          var ps = psIdx >= 0 && backend._plots ? backend._plots[psIdx] : null;
          if (ps && typeof ps.set === "function" && !isNaN(x1) && !isNaN(x2)) {
            var lo = Math.min(x1, x2), hi = Math.max(x1, x2);
            for (var fb = lo; fb <= hi && fb < i; fb++) {
              var fv = (x2 === x1 || isNaN(x2 - x1)) ? y1 : y1 + (y2 - y1) * (fb - x1) / (x2 - x1);
              try { ps.set(fb, fv); } catch (e) {}
            }
          }
          break;
        }
      }
      rt._plotValues[writeTitle] = y;
    }
    // labels
    for (var labelNo in map.labels) {
      var ld = map.labels[labelNo];
      var larr = sites.labels[labelNo];
      var lTitle = ld && ld.title;
      var ly = NaN;
      if (larr && larr.length) {
        for (var m = larr.length - 1; m >= 0; m--) {
          var lb = larr[m];
          if (lb._pineDeleted) continue;
          if (toNum(lb.x) !== i) continue;
          var yy = toNum(lb.y);
          if (lb.yloc === "yloc.belowbar") {
            if (isNaN(low0)) { try { low0 = toNum(rt.low()); } catch (e) {} }
            if (!isNaN(low0)) yy = low0 * 0.995;
          } else if (lb.yloc === "yloc.abovebar") {
            if (isNaN(high0)) { try { high0 = toNum(rt.high()); } catch (e) {} }
            if (!isNaN(high0)) yy = high0 * 1.005;
          }
          ly = yy;
          break;
        }
      }
      rt._plotValues[lTitle] = ly;
    }
    // boxes（上下沿）
    for (var boxNo in map.boxes) {
      var bi = map.boxes[boxNo];
      var barr = sites.boxes[boxNo];
      var bTopT = bi && bi.top && bi.top.title;
      var bBotT = bi && bi.bottom && bi.bottom.title;
      var topY = NaN, botY = NaN;
      if (barr && barr.length) {
        for (var n = barr.length - 1; n >= 0; n--) {
          var bx = barr[n];
          if (bx._pineDeleted) continue;
          var l = toNum(bx.left), r = toNum(bx.right);
          if (isNaN(l) || isNaN(r)) continue;
          if (i < Math.min(l, r) || i > Math.max(l, r)) continue;
          topY = toNum(bx.top);
          botY = toNum(bx.bottom);
          break;
        }
      }
      rt._plotValues[bTopT] = topY;
      rt._plotValues[bBotT] = botY;
    }
  }

  // 构造可直接 push 进 JSServer.studyLibrary 的指标对象
  PineCompiler.buildStudyObject = function (compiled, PineJS) {
    var scriptFn = PineCompiler.makeStudyScript(compiled, PineJS);
    var meta = compiled.metainfo;
    var constructorFn = function () {
      this.main = function (ctx, inputs, out) {
        var rt = new RuntimeCtx(ctx, inputs, (PineJS && PineJS.Std) || null);
        rt.setMetaPlots(meta.plots || []);
        var backend = new StudyBackend(rt, PineJS, (meta && meta.__pineSiteMap) || null);
        // 全量重放时清空旧图形注册表：图表库每次重放都会从第 0 根 bar 重新执行脚本，
        // 若不清空会导致多套线/标签累积叠加、映射错乱（与官方"重放后仅保留一套图形"一致）。
        var _host = (ctx && ctx._ctx) || ctx || {};
        if (_host.__pineSites) {
          _host.__pineSites.lines = {};
          _host.__pineSites.labels = {};
          _host.__pineSites.boxes = {};
        }
        var interp = new Interpreter(backend, compiled.ast);
        interp.runBar(0);
        injectPineDrawings(backend, rt);
        // 暴露线/标签/方框注册表与当前 bar 上下文，供前端 SVG 叠加层渲染（对象级绘制，对齐官方）
        if (typeof window !== "undefined" && window) {
          try {
            var sitesObj = backend._pineSites || {};
            window.__pineSites = sitesObj;
            window.__pineCtx = {
              barIndex: (rt.symbol && rt.symbol.index) || 0,
              bartime: (rt.symbol && rt.symbol.bartime) || 0,
              period: (rt.symbol && rt.symbol.period) || "",
              low: (typeof rt.low === "function") ? rt.low().get(0) : NaN,
              high: (typeof rt.high === "function") ? rt.high().get(0) : NaN
            };
            // 暴露 plot() 通道样式（颜色/线宽），供前端 SVG 折线渲染
            try {
              var plStyles = window.__pinePlotStyles || (window.__pinePlotStyles = {});
              var mPlots = meta.plots || [];
              for (var pi = 0; pi < mPlots.length; pi++) {
                var pt2 = mPlots[pi];
                var ds = (meta.defaults && meta.defaults.styles) ? meta.defaults.styles[pt2.id] : null;
                plStyles[pt2.title] = {
                  color: (ds && ds.color) || "#2962ff",
                  linewidth: (ds && ds.linewidth) || 1,
                  plottype: (ds && ds.plottype) || 0
                };
              }
            } catch (e2) {}
            if (ctx && ctx.__pineOHLCV) window.__pineOHLCV = ctx.__pineOHLCV;
          } catch (e) {}
        }
        var vals = rt.getReturnValues();
        // 临时诊断：记录 main 调用次数与返回值
        if (typeof window !== "undefined" && window) {
          try {
            window.__pineDebug = window.__pineDebug || {
              calls: 0,
              plotTitles: (meta.plots || []).map(function (p) { return p.title; }),
              firstVals: null, lastVals: null,
              linesKeys: 0, labelsKeys: 0,
              curBarIndex: 0, close0: -1, open0: -1, ema0: -1,
              closeType: "", emaType: ""
            };
            window.__pineDebug.calls++;
            if (!window.__pineDebug.firstVals) {
              window.__pineDebug.firstVals = vals.map(function (v) { return v.value; });
              // 首次调用时深度诊断 ctx 结构
              try {
                var rawCtx = rt._ctx;
                var info = {};
                info.ctxCloseType = typeof rawCtx.close;
                info.ctxCloseIsFunc = typeof rawCtx.close === "function";
                info.ctxCloseHasGet = (rawCtx.close && typeof rawCtx.close.get === "function");
                if (info.ctxCloseHasGet) {
                  info.ctxClose0 = rawCtx.close.get(0);
                  info.ctxCloseNeg1 = rawCtx.close.get(-1);
                }
                if (info.ctxCloseIsFunc) {
                  try { info.ctxCloseCall = rawCtx.close(); } catch(e) { info.ctxCloseCall = "ERR:"+e.message; }
                }
                // Std.close
                var sC = rt._std().close(rawCtx);
                info.stdCloseType = typeof sC;
                info.stdCloseHasGet = (sC && typeof sC.get === "function");
                if (info.stdCloseHasGet) {
                  info.stdClose0 = sC.get(0);
                  info.stdCloseNeg1 = sC.get(-1);
                } else {
                  info.stdCloseVal = sC;
                }
                window.__pineDebug.ctxInfo = info;
              } catch (e2) { window.__pineDebug.ctxInfo = "ERR:" + e2.message; }
            }
            window.__pineDebug.lastVals = vals.map(function (v) { return v.value; });
            window.__pineDebug.curBarIndex = (rt.symbol && rt.symbol.index) || -1;
            var so = backend._pineSites || {};
            window.__pineDebug.linesKeys = so.lines ? Object.keys(so.lines).length : 0;
            window.__pineDebug.labelsKeys = so.labels ? Object.keys(so.labels).length : 0;
            // EMA 状态诊断
            try {
              var emaSt = ctx.__pineEmaState || {};
              var ohlcLen = ctx.__pineOHLCV ? ctx.__pineOHLCV.close.length : -1;
              window.__pineDebug.emaState = JSON.stringify(emaSt);
              window.__pineDebug.ohlcLen = ohlcLen;
              window.__pineDebug.closeLast3 = ohlcLen >= 3 ? ctx.__pineOHLCV.close.slice(-3) : [];
            } catch (e3) {}
          } catch (e) {}
        }
        return vals.length ? vals : null;
      };
    };
    return {
      name: compiled.title,
      metainfo: meta,
      constructor: constructorFn
    };
  };

  PineCompiler.runBacktest = function (compiled, bars, inputValues, opts) {
    var backend = new ArrayBackend(bars, inputValues, opts);
    var interp = new Interpreter(backend, compiled.ast);
    backend.env = { i: 0 };
    var warnings = [];
    backend._warnings = warnings;
    try {
      for (var i = 0; i < bars.length; i++) {
        backend.env = { i: i, backend: backend, slots: {}, scalars: {}, functions: {}, declaredNames: [], order: [] };
        interp.runBar(i);
        backend._inputIndex = 0;
        backend.executeOrders(i);
        backend.updateEquity(i);
      }
    } catch (e) {
      if (e && typeof e === "object" && (e.line === undefined || e.line === null || !e.line)) {
        e.line = interp.currentLine || 0;
        e.col = interp.currentCol || 0;
      }
      throw e;
    }
    // 最终统计
    var equity = backend._equity;
    var trades = backend._closedTrades;
    var wins = trades.filter(function (t) { return t.netPnl > 0; });
    var losses = trades.filter(function (t) { return t.netPnl <= 0; });
    var grossWin = wins.reduce(function (s, t) { return s + t.netPnl; }, 0);
    var grossLoss = -losses.reduce(function (s, t) { return s + t.netPnl; }, 0);
    var peak = -Infinity, maxDD = 0;
    for (var i = 0; i < equity.length; i++) {
      if (isNaN(equity[i])) continue;
      peak = Math.max(peak, equity[i]);
      maxDD = Math.max(maxDD, peak - equity[i]);
    }
    var initCap = (opts && opts.initialCapital !== undefined) ? opts.initialCapital : 10000;
    var finalEquity = equity.length ? equity[equity.length - 1] : initCap;
    var stats = {
      initialCapital: initCap,
      finalEquity: finalEquity,
      netProfit: finalEquity - initCap,
      returnPct: (finalEquity - initCap) / initCap * 100,
      tradeCount: trades.length,
      winCount: wins.length,
      lossCount: losses.length,
      winRate: trades.length ? wins.length / trades.length * 100 : 0,
      profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : 0),
      maxDrawdown: maxDD,
      maxDrawdownPct: peak > 0 ? maxDD / peak * 100 : 0
    };
    // 回放标记：策略入场/出场 + plotshape
    var markers = backend._markers.slice();
    var plotSeries = backend._plots;
    var positionSeries = backend._positionSeries;
    return {
      bars: bars,
      trades: trades,
      markers: markers,
      stats: stats,
      equity: equity,
      plots: plotSeries,
      position: positionSeries,
      warnings: warnings
    };
  };

  global.PineRuntime = {
    tokenize: tokenize,
    parse: parse,
    compile: PineCompiler.compile,
    buildStudyObject: PineCompiler.buildStudyObject,
    makeStudyScript: PineCompiler.makeStudyScript,
    runBacktest: PineCompiler.runBacktest,
    colorNew: colorNew,
    colorRgb: colorRgb,
    COLOR_NAMES: COLOR_NAMES
  };
})(typeof window !== "undefined" ? window : globalThis);

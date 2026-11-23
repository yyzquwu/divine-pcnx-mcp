import io,json,re,sys
from bisect import bisect_right
src = sys.argv[1]
check = '--inspect' in sys.argv[2:]
if check:
 limit = 20 * 1024 * 1024
 with (sys.stdin.buffer if src == '-' else open(src, 'rb')) as pdf:
  data = pdf.read(limit + 1)
 if len(data) > limit: raise ValueError('Printout exceeds the PDF size limit')
else:
 data = sys.stdin.buffer.read() if src == '-' else None


paint = {b'S', b's', b'f', b'F', b'f*', b'B', b'B*', b'b', b'b*', b'sh'}
show = {b'Tj', b'TJ', b"'", b'"'}
helvetica = (278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,
             1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,
             333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584)
advances = {'Helvetica': helvetica,
 'Helvetica-Bold': (278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,
                    975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,
                    333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584),
 'Times-Roman': (250,333,408,500,500,833,778,180,333,333,500,564,250,333,250,278,500,500,500,500,500,500,500,500,500,500,278,278,564,564,564,444,
                 921,722,667,667,722,611,556,722,722,333,389,722,611,889,722,722,556,722,667,556,611,722,722,944,722,722,611,333,278,333,469,500,
                 333,444,500,444,500,444,333,500,500,278,278,500,278,778,500,500,500,500,333,389,278,500,500,722,500,500,444,480,200,480,541)}
latin_faces = frozenset(advances)
advances.update({'Helvetica-Oblique': helvetica, 'Helvetica-BoldOblique': advances['Helvetica-Bold'], 'Courier': (600,)*95,
 'Times-Bold': (250,333,555,500,500,1000,833,278,333,333,500,570,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,
                930,722,667,722,722,667,611,778,778,389,500,778,667,944,722,778,611,778,722,556,667,722,722,1000,722,722,667,333,278,333,581,500,
                333,500,556,444,556,444,333,500,556,278,333,556,278,833,556,500,556,556,444,389,333,556,500,722,500,500,444,394,220,394,520)})
font_keys = {'BaseFont', 'Encoding', 'Name', 'Subtype', 'Type'}
link_keys = {'A', 'Border', 'BS', 'Contents', 'Dest', 'F', 'H', 'M', 'NM', 'P', 'QuadPoints', 'Rect', 'StructParent', 'Subtype', 'Type'}
link_actions = {'URI': {'S', 'Type', 'URI'}, 'GoTo': {'D', 'S', 'Type'}}
state_keys = {'BM', 'CA', 'SMask', 'Type', 'ca'}
escape = rb'\\([()\\]|[0-3][0-7]{2})'
literal = rb'\((?:[^()\\]|'+escape+rb')*\)|<[0-9A-Fa-f ]*>'
space = rb'[\x00\t\n\f\r ]'
number = rb'[+-]?(?:\d{1,8}(?:\.\d{0,8})?|\.\d{1,8})'
operand = re.compile(number)
dash_pair = number+space+rb'+'+number
token = re.compile(space+rb'+|%[^\r\n]*|\['+space+rb'*(?:'+literal+rb'|'+dash_pair+rb')?'+space+rb'*\]|'+literal+rb'|/\w+|[+\-.0-9]+|[A-Za-z][A-Za-z*]*')


def contains(a, b):
 return a[0] <= b[0] and a[1] <= b[1] and a[2] >= b[2] and a[3] >= b[3]


def touches(a, b):
 return max(a[0], b[0]) <= min(a[2], b[2]) and max(a[1], b[1]) <= min(a[3], b[3])


def literal_byte(match):
 value = match[1]
 return bytes([int(value,8)]) if len(value) == 3 else value


def grid_lines(marks, rows):
 # Require a closed lattice. One blank body cell is allowed when the header
 # and at least one full body row still anchor the table.
 # A vertical stroke or an incomplete network cannot qualify on its own.
 lines = {i:r for i,k,r,_ in marks if k in ('line','vertical')}
 pending, accepted = set(lines), set()
 for seed in (i for i,k,_,_ in marks if k == 'vertical'):
  if seed in accepted: continue
  pending.remove(seed)
  component = [seed]
  for i in component:
   neighbors = {j for j in pending if touches(lines[i],lines[j])}
   component.extend(neighbors)
   pending.difference_update(neighbors)
  if len(component) == 1: continue  # A detached stroke needs separate margin proof.
  actual = {lines[i] for i in component}
  xs = sorted({x for x,_,r,_ in actual if x == r})
  ys = sorted({y for _,y,_,t in actual if y == t})
  if (len(xs) < 3 or len(ys) < 3 or any(b-a < 12 for axis in (xs,ys) for a,b in zip(axis,axis[1:]))
      or len(component) != len(xs)+len(ys)): return None
  expected = {(x,ys[0],x,ys[-1]) for x in xs} | {(xs[0],y,xs[-1],y) for y in ys}
  cells = (len(xs)-1)*(len(ys)-1)
  if actual != expected or cells > len(rows)+1: return None
  occupied = set()
  for _,left,base,box in rows:
   col, row = bisect_right(xs,left)-1, bisect_right(ys,base)-1
   if 0 <= col < len(xs)-1 and 0 <= row < len(ys)-1 and contains((xs[col],ys[row],xs[col+1],ys[row+1]),box):
    occupied.add((col,row))
  if len(occupied) != cells and (len(ys) < 4 or len(occupied) != cells-1 or
                               any((col,len(ys)-2) not in occupied for col in range(len(xs)-1))): return None
  accepted.update(component)
 return accepted


def margin_rule(kind, rect, body, bounds):
 x,y,r,t = rect
 left,bottom,right,top = body
 if kind == 'vertical':
  return y <= bottom and t >= top and (0 < left-x <= 36 or 0 < x-right <= 36)
 if kind == 'line':
  return y < bottom and y-bounds[1] <= min(72,(bounds[3]-bounds[1])/6) and x <= left+6 and r >= right
 return False


def decorations(raw, bounds, fonts):
 # Prove a restricted paint program in page coordinates. Any other operators, fonts,
 # paths, transparency, clipping or paint order require review on a decorated page.
 if len(raw) > 1024 * 1024 or max(map(abs,bounds)) > 8192: return False
 args, stack, path, rows, marks = [], [], [], [], []
 dashed, dashed_marks = False, set()
 width, stroke, fill, size, leading, tx, ty = 1, 0, 0, 0, 0, 0, 0
 font, shifts = None, 0
 bt, pos, end = False, None, 0
 for i, match in enumerate(token.finditer(raw)):
  if end != match.start() or i >= 12000: return False
  end, op = match.end(), match[0]
  if not op.strip(b'\x00\t\n\f\r ') or op.startswith(b'%'): continue
  if op[:1] in b'/([<+-0123456789.':
   args.append(float(op) if operand.fullmatch(op) else op)
   if len(args) > 6: return False
   continue
  a, args = args, []
  n = len(a)
  nums = all(isinstance(v, float) for v in a)
  if op == b'q' and not n and not bt and not path and len(stack) < 24:
   stack.append((width, stroke, fill, size, leading, tx, ty, font, shifts, dashed))
  elif op == b'Q' and not n and not bt and not path and stack:
   width, stroke, fill, size, leading, tx, ty, font, shifts, dashed = stack.pop()
  elif op == b'cm' and not bt and not path and n == 6 and nums and a[:4] == [1,0,0,1]:
   tx,ty = tx+a[4],ty+a[5]
   shifts += bool(a[4] or a[5])
   if shifts > 8 or max(abs(tx),abs(ty),abs(a[4]),abs(a[5])) > 8192: return False
  elif op == b'BT' and not n and not bt and not path: bt, pos = True, None
  elif op == b'ET' and not n and bt: bt = False
  elif op == b'Tf' and bt and n == 2 and a[0] in fonts and isinstance(a[1], float) and 4 <= a[1] <= 36:
   font, size = fonts[a[0]], a[1]
  elif op == b'TL' and bt and n == 1 and nums and 0 <= a[0] <= 72: leading = a[0]
  elif op == b'Tm' and bt and n == 6 and nums and a[:4] == [1,0,0,1]: pos = a[4:]
  elif op == b'T*' and bt and not n and pos is not None: pos[1] -= leading
  elif op in (b'Tj', b'TJ') and bt and pos is not None and size and n == 1 and isinstance(a[0], bytes) and fill <= .35:
   value = a[0][1:-1].strip() if op == b'TJ' and a[0].startswith(b'[') else a[0] if op == b'Tj' else b''
   if not re.fullmatch(literal, value): return False
   try: s = bytes.fromhex(value[1:-1].decode()) if value.startswith(b'<') else re.sub(escape, literal_byte, value[1:-1])
   except ValueError: return False
   face, latin = font
   latin = latin and face in latin_faces
   if not s.strip() or any(not (32 <= c <= 126 or latin and 192 <= c <= 255 and c not in (215,247)) for c in s): return False
   x,y = pos[0]+tx,pos[1]+ty
   widths = advances[face]
   advance = sum(widths[c-32] if c < 127 else 1200 for c in s)*size/1000
   # The restricted Helvetica sets exclude descending letters. The wider
   # set includes comma (0.149 em below baseline), so needs more clearance.
   plain = face == 'Helvetica' and s.isascii()
   descent = .31
   if plain:
    descent = .035 if re.fullmatch(rb'[A-PR-Z ]+',s) else .17 if re.fullmatch(rb'[A-PR-Za-fh-ik-or-xz0-9 .,:!]+',s) else .28
   side = .12 if plain else .24
   # The supported core fonts' printable ASCII ink fits within 0.85 em
   # above baseline. Accented WinAnsi glyphs retain the wider envelope.
   rise = .85 if s.isascii() else 1.05
   # Allow for renderer rounding through the bounded translation stack.
   pad = .02 if shifts else 0
   box = (x-side*size-pad, y-descent*size-pad, x+advance+side*size+pad, y+rise*size+pad)
   if not contains(bounds, box): return False
   rows.append((i, x, y, box))
   pos = None  # A second show needs an explicit text matrix.
  elif op == b'T*' and bt and not n: pass  # Trailing T* before ET (ReportLab).
  elif op in (b'G', b'g', b'RG', b'rg') and not bt and nums and n == (1 if len(op) == 1 else 3) and 0 <= min(a) <= max(a) <= 1:
   if op.isupper(): stroke = min(a)
   elif min(a) == max(a): fill = a[0]
   else: return False
  # Line width is graphics state at stroke time, including after m/l/re.
  elif op == b'w' and not bt and n == 1 and nums and 0 < a[0] <= 2: width = a[0]
  elif op == b'd' and not bt and not path and n == 2 and isinstance(a[0],bytes) and a[0].startswith(b'[') and a[1] == 0:
   pattern = a[0][1:-1].strip(b'\x00\t\n\f\r ')
   if pattern and (not re.fullmatch(dash_pair,pattern) or not all(2 <= float(v) <= 12 for v in re.split(space+rb'+',pattern))): return False
   dashed = bool(pattern)
  elif op in (b'J', b'j') and not bt and not path and a in ([0],[1]): pass
  elif op == b'n' and not bt and not n and not path: pass
  elif op in (b'm', b're') and not bt and not path and nums and n == (2 if op == b'm' else 4): path = [a]
  elif op == b'l' and not bt and len(path) == 1 and len(path[0]) == 2 and n == 2 and nums: path.append(a)
  elif op == b'h' and not bt and not n and len(path) == 1 and len(path[0]) == 4: pass
  elif op in (b'S', b'f', b'f*', b'F') and not bt and not n and path:
   line = len(path) == 2
   if line:
    (x,y),(right,top) = path
    x,right = sorted((x,right))
    y,top = sorted((y,top))
    if x != right and y != top or op != b'S': return False
   else:
    if len(path[0]) != 4: return False
    x,y,w,h = path[0]
    if h < 10: return False
    right,top = x+w,y+h
   rect = (x+tx,y+ty,right+tx,top+ty)
   if op != b'S' and max(abs(v-b) for v,b in zip(rect,bounds)) <= .01: rect = bounds
   vertical = line and x == right
   if (top-y < 24 if vertical else right-x < 36) or not contains(bounds, rect) or (stroke >= .85 if op == b'S' else fill < .85): return False
   kind = 'vertical' if vertical else 'line' if line else 'border' if op == b'S' else 'fill'
   if dashed and op == b'S':
    if kind != 'line' or dashed_marks: return False
    dashed_marks.add(i)  # The full stroke envelope covers every repeated dash.
   marks.append((i,kind,rect,width/2))
   path = []
  else: return False
 if end != len(raw) or args or stack or bt or path or not rows or not marks: return False

 grid = grid_lines(marks,rows)
 if grid is None or grid & dashed_marks: return False
 boxes = [box for _,_,_,box in rows]
 body = tuple(f(b[i] for b in boxes) for i,f in enumerate((min,min,max,max)))
 multiple_rows = len({base for _,_,base,_ in rows}) > 1
 used, occupied = set(), []
 for seq, kind, rect, half in marks:
  x,y,r,t = rect
  if kind == 'fill' and rect == bounds:
   if seq == marks[0][0] and seq < rows[0][0]: continue
   return False
  if kind == 'fill':
   if any(touches(rect, box) for order,_,_,box in rows if order < seq): return False
   anchors = [order for order,left,base,box in rows if seq < order and x <= left <= x+6 and y < base < t
              and r-left >= .9*(box[2]-left)]
   solid = rect
  else:
   strips = [(x-half,y-half,r+half,t+half if kind == 'vertical' else y+half)]
   if kind == 'border':
    strips.extend([(x-half,t-half,r+half,t+half),(x-half,y,x+half,t),(r-half,y,r+half,t)])
   if any(touches(edge, box) for edge in strips for _,_,_,box in rows): return False
   if seq in grid: continue
   if kind == 'line':
    anchors = [order for order,left,base,box in rows if x <= left+6 and box[2] <= r+6 and abs(y-base) <= 28]
    solid = (x-half,y-3,r+half,y+3)
   elif kind == 'vertical':
    anchors, solid = [], strips[0]
   else:
    anchors = [order for order,_,_,box in rows if contains(rect, box)]
    solid = rect
  if not anchors and not (seq not in dashed_marks and multiple_rows and margin_rule(kind,rect,body,bounds)): return False
  if any(touches(solid, prior) for group,prior in occupied if group == kind): return False
  anchor = min(anchors, key=lambda a: abs(a-seq)) if anchors else None
  if (kind, anchor) in used: return False
  used.add((kind, anchor)); occupied.append((kind, solid))
 return True


def fallback_opaque(stream, resources, has_text, depth=0, state=(False,False,0)):
 from pypdf.generic import ContentStream
 if depth >= 24:
  return True
 stack = []
 fill, stroke, mode = state
 for args, op in stream.operations:
  if op == b'Do':
   xobj = resources['/XObject'][args[0]]
   if xobj.get('/Subtype') != '/Form' or xobj.get('/Group') or fallback_opaque(
       ContentStream(xobj, stream.pdf), xobj['/Resources'] if '/Resources' in xobj else resources, has_text, depth+1, (fill,stroke,mode)):
    return True
  elif op == b'INLINE IMAGE' or op in paint:
   return True
  elif op == b'Tf' and resources['/Font'][args[0]].get('/Subtype') == '/Type3':
   return True
  elif op == b'gs':
   gs = resources['/ExtGState'][args[0]]
   if (any(k[1:] not in state_keys for k in gs) or gs.get('/SMask', '/None') != '/None'
       or gs.get('/ca', 1) != 1 or gs.get('/CA', 1) != 1 or gs.get('/BM', '/Normal') != '/Normal'): return True
  elif op == b'q': stack.append((fill, stroke, mode))
  elif op == b'Q' and stack: fill, stroke, mode = stack.pop()
  elif op == b'Tr': mode = args[0]
  elif op in (b'g',b'rg',b'k'): fill = all(a == (0 if op == b'k' else 1) for a in args)
  elif op in (b'G',b'RG',b'K'): stroke = all(a == (0 if op == b'K' else 1) for a in args)
  elif op in show and (not has_text or mode not in (0,1,2) or (mode == 1 or fill) and (mode == 0 or stroke)): return True
 return False


try:
 import pymupdf as f
except ModuleNotFoundError as e:
 if e.name != 'pymupdf': raise
 from pypdf import PdfReader
 d = PdfReader(io.BytesIO(data) if data is not None else src).pages
 read = lambda p: p.extract_text() or ''
 def invisible(a):
  if '/A' in a:
   action = a['/A']
   allowed = link_actions.get(action.get('/S','')[1:])
   if not allowed or any(k[1:] not in allowed for k in action): return False
  return (a.get('/Subtype') == '/Link' and all(k[1:] in link_keys for k in a)
          and ('/Border' in a or '/BS' in a)
          and ('/Border' not in a or a['/Border'] == [0,0,0])
          and ('/BS' not in a or a['/BS'].get('/W') == 0 and a['/BS'].get('/S', '/S') == '/S'))
 def opaque(p, has_text):
  stream = p.get_contents()
  if any(not invisible(a.get_object()) for a in p.annotations or []) or p.get('/Group'): return True
  resources = p['/Resources'] if '/Resources' in p else {}
  if stream is None: return False
  raw = stream.get_data()
  if not fallback_opaque(stream, resources, has_text): return False
  if not has_text or p.rotation or p.user_unit != 1 or p.mediabox != p.cropbox: return True
  fonts = {n.encode(): (face,a.get('/Encoding') == '/WinAnsiEncoding')
           for n,obj in (resources['/Font'] if '/Font' in resources else {}).items()
           if (face := (a := obj.get_object()).get('/BaseFont','')[1:]) in advances and a.get('/Subtype') == '/Type1'
           and all(k[1:] in font_keys for k in a) and a.get('/Encoding') in (None, '/WinAnsiEncoding', '/StandardEncoding')}
  return not decorations(raw, tuple(map(float, p.mediabox)), fonts)
else:
 f.TOOLS.mupdf_display_errors(False);f.TOOLS.mupdf_display_warnings(False)
 d,read = (f.open(stream=data,filetype='pdf') if data is not None else f.open(src)),lambda p: p.get_text()
 if check:
  m = f.mupdf
  native_pdf = m.pdf_document_from_fz_document(d.this)
 def keys(obj):
  return {m.pdf_to_name(m.pdf_dict_get_key(obj,i)) for i in range(m.pdf_dict_len(obj))}
 def unsafe_states(p):
  page = m.pdf_lookup_page_obj(native_pdf, p.number)
  resources = [m.pdf_dict_get_inheritable(page, m.pdf_new_name('Resources'))]
  for x,*_ in p.get_xobjects():
   form = m.pdf_load_object(native_pdf,x)
   if not m.pdf_is_null(m.pdf_dict_gets(form,'Group')): return True
   resources.append(m.pdf_dict_gets(form,'Resources'))
  for res in resources:
   states = m.pdf_dict_gets(res,'ExtGState')
   for i in range(m.pdf_dict_len(states)):
    state = m.pdf_dict_get_val(states,i)
    if not m.pdf_is_dict(state) or not keys(state) <= state_keys: return True
    for key,default in (('SMask','None'),('BM','Normal')):
     value = m.pdf_dict_gets(state,key)
     if not m.pdf_is_null(value) and m.pdf_to_name(value) != default: return True
  return False
 def invisible(x):
  get = lambda k: d.xref_get_key(x,k)
  fields = set(d.xref_get_keys(x))
  if 'A' in fields:
   action = m.pdf_dict_gets(m.pdf_load_object(native_pdf,x),'A')
   allowed = link_actions.get(m.pdf_to_name(m.pdf_dict_gets(action,'S')))
   if not allowed or not keys(action) <= allowed: return False
  return (get('Subtype') == ('name','/Link') and fields <= link_keys and fields.intersection(('Border','BS'))
          and ('Border' not in fields or get('Border') == ('array','[0 0 0]'))
          and ('BS' not in fields or get('BS/W') == ('int','0') and get('BS/S') in (('null','null'),('name','/S'))))
 def opaque(p, has_text):
  fonts = p.get_fonts(full=True)
  if (any(not invisible(x) for x,_,_ in p.annot_xrefs()) or any(font[2] == 'Type3' for font in fonts)
      or d.xref_get_key(p.xref,'Group')[0] != 'null' or unsafe_states(p)): return True
  kinds = {kind for kind,_ in p.get_bboxlog()}
  if (kinds and not has_text or kinds - {'fill-text','stroke-text','fill-path','stroke-path'}): return True
  if not kinds.intersection(('fill-path','stroke-path')):
   return has_text and any(s['opacity'] != 1 or s['color'] and all(c == 1 for c in s['color']) for s in p.get_texttrace())
  if p.rotation or p.mediabox != p.cropbox or d.xref_get_key(p.xref,'UserUnit') not in (('null','null'),('int','1')): return True
  names = {('/'+name).encode(): (font,enc == ('name','/WinAnsiEncoding'))
           for x,_,typ,font,name,_,owner in fonts if owner == 0 and font in advances and typ == 'Type1'
           and set(d.xref_get_keys(x)) <= font_keys and (enc := d.xref_get_key(x,'Encoding')) in
           (('null','null'),('name','/WinAnsiEncoding'),('name','/StandardEncoding'))}
  return not decorations(p.read_contents(), tuple(p.mediabox), names)


def page_data(i, p):
 text = read(p)
 result = {'page': i+1, 'text': text}
 if check:
  has_text = bool(text.strip())
  result['coverage'] = 'uninspectable' if opaque(p, has_text) else 'text' if has_text else 'blank'
 return result


if len(d)>200: raise ValueError('Printout exceeds 200-page limit')
print('PCNX_PDF_JSON='+json.dumps([page_data(i,p) for i,p in enumerate(d)],ensure_ascii=True))

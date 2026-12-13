import json,re,collections
W=json.load(open('/tmp/world.json')); MN=json.load(open('/tmp/mapnames.json'))
names={int(k):v.replace('\x00','').strip() for k,v in MN['names'].items()}
names.update({29:'투베크 용병단(마을)',162:'나루 전초기지(마을)',295:'탈라가론 전초기지(마을)'})
AREAS=[('카마엘',lambda i:2<=i<=28),('인페르노',lambda i:164<=i<=191),('스티지아',lambda i:245<=i<=279),('게헨나',lambda i:128<=i<=161),('디스테아',lambda i:31<=i<=63),('말보르제',lambda i:283<=i<=293),('마케루시아',lambda i:228<=i<=240)]
def area(i):
    for n,f in AREAS:
        if f(i): return n
    return ''
maps={}
for k,m in W.items():
    i=int(k); T=m['T']; ex=[]
    def real(t):
        pts=sorted(T.get(str(t),[]),key=lambda p:(p[1],p[0]))
        Wd=None
        for a in pts:
            for b in pts:
                if b[1]==a[1]+1 and a[0]>b[0]: Wd=a[0]-b[0] if Wd is None else min(Wd,a[0]-b[0])
        if not pts: return None
        if not Wd: return (pts[0][0],pts[0][1],None)
        p=min(pts,key=lambda p:p[1]*10000+p[0]); x=p[0]%Wd; y=p[1]+p[0]//Wd
        # choose representation with smallest y having x<Wd
        cands=[(q[0]%Wd,q[1]+q[0]//Wd) for q in pts]
        c=collections.Counter(cands).most_common(1)[0][0]
        return (c[0],c[1],Wd)
    for key,vals in m['P'].items():
        if not key.isdigit(): continue
        t=int(key)
        if not (20<=t<90): continue
        for v in vals:
            p=v.split(',')
            if len(p)<4 or not p[0].lstrip('-').isdigit(): continue
            to=int(p[0]); r=real(t)
            side='위' if 20<=t<30 else '왼쪽' if 40<=t<50 else '오른쪽' if 60<=t<70 else '아래' if 80<=t<90 else '?'
            ex.append({'t':t,'to':to,'side':side,'y':r[1] if r else None,'lock':p[1]!='E'})
    # disambiguate same-side exits
    by=collections.defaultdict(list)
    for e in ex: by[e['side']].append(e)
    for side,es in by.items():
        ys=sorted(set(e['y'] for e in es if e['y'] is not None))
        for e in es:
            lab={'왼쪽':'왼쪽 끝','오른쪽':'오른쪽 끝','위':'위쪽 출구','아래':'아래쪽 출구(밑으로)'}.get(side,'출구')
            if len(set(x['to'] for x in es))>1 and len(ys)>1 and e['y'] is not None and side in('왼쪽','오른쪽'):
                r=ys.index(e['y'])
                lab+=' · '+('맨 위' if r==0 else '맨 아래' if r==len(ys)-1 else '가운데')+' 길'
            e['lab']=lab
    mons=set()
    for key,vals in m['P'].items():
        if key.startswith('M_') or key.startswith('MB_'):
            for v in vals:
                mm=re.match(r'(\d+):',v)
                if mm: mons.add(int(mm.group(1)))
    maps[i]={'n':names.get(i,'맵 %d'%i),'a':area(i),'x':[[e['lab'],e['to'],1 if e['lock'] else 0] for e in ex],'mons':sorted(mons),
             'mine':int('MO_Mine' in m['P']),'plant':int('MO_Plant' in m['P'])}
# portals between regions (the blue-sphere portal objects). The first four pairs follow the game's own quest text; the last two are estimates.
PORT=[(19,164,0),(21,264,0),(13,61,0),(181,128,0),(146,295,1),(63,228,1)]
for a,b,est in PORT:
    for x,y in ((a,b),(b,a)):
        if x in maps and y in maps: maps[x]['x'].append(['포탈(푸른 구슬)'+(' · 추정' if est else ''),y,0])
# name index
def norm(s): return re.sub(r'[\s의]','',s)
base=collections.defaultdict(list)
for i,m in maps.items():
    b=norm(re.sub(r'-\d+$','',m['n']).replace('(마을)',''))
    base[b].append(i)
alias={'투베크':[29],'나루':[162],'탈라가론전초기지':[295],'탈라가론':[295],'폭군계곡':base.get('폭군협곡',[]),'죽음협곡하층부':base.get('죽음협곡',[]),'죽음협곡상층부':base.get('죽음협곡',[])}
for k,v in alias.items(): base[k]=v
areaidx={n:[i for i in maps if f(i)] for n,f in AREAS}
NPC={29:['바론','지나','에반','에밀','다일','켄','미라츠','츄','주니어','페르나'],162:['자콥','리차드','레우스','다비치','호산','앨리스'],295:['디란','켈락','베로스','누토프','루브미아','레오나']}
monmaps=collections.defaultdict(list)
for i,m in maps.items():
    for x in m['mons']: monmaps[x].append(i)
def mentions(text):
    t=norm(re.sub(r'&[a-zA-Z0-9]','',text)); out=[]
    for b,ids in base.items():
        for mm in re.finditer(re.escape(b),t): out.append((mm.start(),len(b),'map',b,ids))
    for a,ids in areaidx.items():
        for mm in re.finditer(a,t): out.append((mm.start(),len(a),'area',a,ids))
    # drop shorter overlapping
    out.sort(key=lambda o:(o[0],-o[1])); res=[]
    for o in out:
        if any(o[0]>=r[0] and o[0]<r[0]+r[1] for r in res): continue
        res.append(o)
    return res
quests={}
for l in open('/tmp/quests.txt',encoding='utf-8',errors='replace'):
    g=lambda k:(re.search(r'\|s%s=([^|\n]*)'%k,l) or [0,''])[1]
    qid=int(l.split()[1]); name=g('4').strip(); kind=int(re.search(r'b15=(\d+)',l).group(1))
    desc=l.split('|s5c=')[1].strip() if '|s5c=' in l else ''
    clean=re.sub(r'&[a-zA-Z0-9]','',desc).replace('||','\n').replace('|','\n').strip()
    s18=[x for x in g('18').strip().split(',') if x.strip().lstrip('-').isdigit()]
    X=[int(x) for x in re.search(r'X62=(\S+)',l).group(1).strip(',').split(',')]
    B=[int(x) for x in re.search(r'B47=(\S+)',l).group(1).strip(',').split(',')]
    tg=[]; why=''
    men=mentions(desc)
    def text_target():
        if not men: return [],''
        first=men[0]
        if first[2]=='area':
            # a map name of the same area right after?
            for o in men[1:]:
                if o[2]=='map' and set(o[4])&set(first[4]): return o[4],o[3]
            return first[4],first[3]
        return first[4],first[3]
    t2=re.sub(r'&[a-zA-Z0-9]','',desc)
    mapm=[o for o in men if o[2]=='map' and not (set(o[4])<= {29,162,295})]
    townm=[o for o in men if o[2]=='map' and set(o[4])<= {29,162,295} and (o[3]!='탈라가론' )]
    aream=[o for o in men if o[2]=='area']
    npct=None; bp=10**9
    for town,ns in NPC.items():
        for n in ns:
            p=t2.find(n)
            if p>=0 and p<bp: bp=p; npct=town
    if kind==4 and X[1] in maps: tg=[X[1]]; why='배달'
    elif kind in (1,2):
        why='사냥' if kind==2 else '수집'
        ids=[int(x) for x in s18[0::2]] if kind==2 else [X[1]]+([X[3]] if X[3]>255 else [])
        for x in ids: tg+=monmaps.get(x,[])
        if not tg and mapm: tg=mapm[0][4]
        if not tg and aream: tg=aream[0][4]
        if not tg and kind==1 and ('채집' in desc or '광석' in desc): tg=[i for i,m in maps.items() if m['mine']]; why='채집 · 광맥이 있는 맵'
    else:
        why='이동/대화'
        if mapm: tg=mapm[0][4]
        elif townm: tg=townm[0][4]
        elif npct: tg=[npct]
        elif aream: tg=aream[0][4]
    # report town: last NPC mentioned
    rep=None; t2=re.sub(r'&[a-zA-Z0-9]','',desc); best=-1
    for town,ns in NPC.items():
        for n in ns:
            p=t2.rfind(n)
            if p>best: best=p; rep=town
    quests[qid]={'n':name,'d':clean,'k':kind,'t':sorted(set(tg)),'w':why,'r':rep}
json.dump({'maps':{str(i):{'n':m['n'],'a':m['a'],'x':m['x']} for i,m in maps.items()},'quests':{str(k):v for k,v in quests.items()}},open('/tmp/guide/guide.json','w'),ensure_ascii=False,separators=(',',':'))
import os; print(os.path.getsize('/tmp/guide/guide.json'))
for k,v in quests.items(): print(k,v['n'],v['k'],[maps[i]['n'] for i in v['t']][:4],len(v['t']),'보고:',maps[v['r']]['n'] if v['r'] else None)

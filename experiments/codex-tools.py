import json,subprocess,sys
def names(args):
    r=subprocess.run(['codex','debug','prompt-input','hello']+args,capture_output=True,text=True,encoding='utf-8',cwd=__import__('tempfile').gettempdir())
    try: d=json.loads(r.stdout)
    except Exception: return ['ERR '+(r.stderr or r.stdout)[:300]]
    out=[]
    def walk(t,prefix=''):
        if isinstance(t,dict):
            if 'tools' in t and isinstance(t['tools'],list):
                for x in t['tools']: walk(x,prefix+(t.get('name','')+'.' if t.get('type')=='namespace' else ''))
            elif t.get('name'): out.append(prefix+t['name'])
        elif isinstance(t,list):
            for x in t: walk(x,prefix)
    for item in d:
        if item.get('type')=='additional_tools': walk({'tools':item['tools']})
    return out
if __name__=='__main__':
    sets={
     'baseline':[],
     'features-off':sum([['--disable',f] for f in ['shell_tool','unified_exec','view_image','image_generation','browser_use','computer_use','apps','plugins','hooks','goals','in_app_browser','sleep_tool','tool_suggest','multi_agent','code_mode_host']],[]),
    }
    for k,a in sets.items():
        n=names(a); print('==',k,len(n)); print(', '.join(n)[:1200])

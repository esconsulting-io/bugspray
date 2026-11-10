"""Validate site navigation, local links/assets, JSON snippets and repository targets."""
import json
import re
import subprocess
from pathlib import Path
from urllib.parse import urlparse, unquote

site = Path(__file__).resolve().parents[1]
repo = site.parent
config = json.loads((site / 'docs.json').read_text())
pages = {str(p.relative_to(site).with_suffix('')): p for p in site.rglob('*.mdx') if 'node_modules' not in p.parts}
nav = set()
def walk(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key == 'pages':
                nav.update(p for p in item if isinstance(p, str))
            walk(item)
    elif isinstance(value, list):
        for item in value:
            walk(item)
walk(config['navigation'])
assert nav == pages.keys(), f'Navigation mismatch: {nav ^ pages.keys()}'
links = 0
snippets = 0
for route, page in pages.items():
    text = page.read_text()
    for language, code in re.findall(r'```([^\n]*)\n(.*?)\n```', text, re.S):
        assert language.strip(), f'{route}: untyped code block'
        if language == 'sh':
            result = subprocess.run(['sh', '-n'], input=code, text=True, capture_output=True)
            assert result.returncode == 0, f'{route}: {result.stderr}'
        if language == 'json':
            json.loads(code)
            snippets += 1
    for url in re.findall(r'\]\(([^\s)]+)\)|href="([^"]+)"', text):
        target = next(x for x in url if x)
        parsed = urlparse(target)
        if target.startswith('/'):
            local = unquote(parsed.path).lstrip('/')
            assert local in pages or (site / local).is_file(), f'{route}: missing {target}'
        elif parsed.netloc == 'github.com' and parsed.path.startswith('/esconsulting-io/bugspray/blob/main/'):
            local = unquote(parsed.path.removeprefix('/esconsulting-io/bugspray/blob/main/'))
            assert (repo / local).is_file(), f'{route}: missing source {local}'
        links += 1
for asset in [config['favicon'], *config['logo'].values()]:
    assert (site / asset.lstrip('/')).is_file(), asset
assert json.loads((site/'examples/finding.json').read_text()) == json.loads(re.search(r'```json\n(.*?)\n```', pages['quickstart'].read_text(), re.S)[1])
assert json.loads((site/'examples/suites.json').read_text()) == json.loads(re.search(r'```json\n(.*?)\n```', pages['guides/register-suites'].read_text(), re.S)[1])
print(f'Passed: {len(pages)} navigated pages, {links} links, {snippets} JSON blocks, branding and example files.')

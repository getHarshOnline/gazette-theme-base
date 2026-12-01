#!/usr/bin/env python3
"""Render consent controls with the actual Gazette SDK, without contacting a provider."""
import argparse
from html.parser import HTMLParser
import json
from pathlib import Path
import shutil
import tempfile
import tomllib

from reading import SHELL_RESOURCES, BASE, CHROME, run
from feeds import page


class Consent(HTMLParser):
    def __init__(self, source):
        super().__init__()
        self.fields, self.scripts, self.inputs, self.links, self.banners, self.choices = [], [], [], [], [], []
        self.settings = []
        self.banner_paragraphs = []
        self.in_banner, self.banner_paragraph = False, None
        self.binding, self.in_binding = "", False
        self.depth, self.media = [], []
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if 'data-reading-depth' in attrs:
            self.depth.append(attrs['data-reading-depth'])
        if tag == 'video':
            self.media.append(attrs)
        if tag == 'fieldset' and 'data-analytics-consent' in attrs:
            self.fields.append(attrs)
        if tag == 'input' and attrs.get('name') == 'analytics-consent':
            self.inputs.append(attrs)
        if tag == 'aside' and 'data-analytics-banner' in attrs:
            self.banners.append(attrs)
            self.in_banner = True
        if tag == 'p' and self.in_banner:
            self.banner_paragraph = {"text": "", "links": []}
            self.banner_paragraphs.append(self.banner_paragraph)
        if tag == 'button' and 'data-analytics-choice' in attrs:
            self.choices.append(attrs)
        if tag in ('a', 'button') and attrs.get('data-command-trigger') == 'settings':
            self.settings.append((tag, attrs))
        if tag == 'a':
            self.links.append(attrs)
            if self.banner_paragraph is not None:
                self.banner_paragraph["links"].append(attrs.get("href"))
        if tag == 'script':
            self.scripts.append(attrs)
            self.in_binding = 'data-analytics-binding' in attrs

    def handle_data(self, data):
        if self.in_binding:
            self.binding += data
        if self.banner_paragraph is not None:
            self.banner_paragraph["text"] += data

    def handle_endtag(self, tag):
        if tag == 'script':
            self.in_binding = False
        if tag == 'p':
            self.banner_paragraph = None
        if tag == 'aside':
            self.in_banner = False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--gazette', required=True)
    parser.add_argument('--sdk', type=Path, required=True, help='Gazette sdk/js/browser-resources.toml')
    parser.add_argument('--base-url', default='https://example.test/', help='Local origin for optional headed browser inspection')
    parser.add_argument('--keep', action='store_true', help='Keep neutral pages for browser testing')
    args = parser.parse_args()
    sdk = args.sdk.resolve(strict=True)
    sdk_manifest = tomllib.loads(sdk.read_text())
    sdk_package = sdk_manifest['package']
    sdk_inputs = sorted({sdk.name, *(entry for resource in sdk_manifest['resources'].values() for entry in resource['inputs'])})
    work = Path(tempfile.mkdtemp(prefix='base-analytics-'))
    try:
        content = work / 'content'
        content.mkdir()
        article = page('page:home', 'A neutral article', '/', 'article')
        article += '\n[A video in this article](https://www.youtube.com/watch?v=demoVideo01&t=1)\n'
        article += '\n' + ('\nA specimen paragraph separates the measured points in the article body. ' * 8 + '\n') * 28
        (content / 'home.md').write_text(article)
        (content / 'privacy.md').write_text(page('page:privacy', 'Privacy', '/privacy/', 'utility'))
        (content / 'listing.md').write_text(page('page:listing', 'Listing', '/listing/', 'index'))
        landing = page('page:screening', 'Screening', '/screening/', 'utility')
        landing += '''
[A video on the landing](https://youtu.be/demoVideo02)

:::project-media {kind="walkthrough",label="Recorded specimen",src="/media/specimen.mp4",poster="/media/specimen.png",transcript="/transcripts/specimen/",transcript_label="Read the specimen transcript"}
A neutral specimen plays in the browser's own player.
:::
'''
        (content / 'screening.md').write_text(landing)
        copy = {key: key.title() for key in ['title', 'description', 'allow', 'decline', 'privacy', 'off', 'loading', 'on', 'failed', 'reload', 'reload-action', 'storage',
                                           'banner-title', 'banner-settings', 'banner-settings-intro',
                                           'privacy-intro', 'privacy-explanation']}
        copy['consent-version'] = 'initial'
        failures = []
        for name in ['enabled', 'disabled', 'missing-privacy', 'external-privacy', 'missing-copy', 'missing-version']:
            stages = work / name
            stages.mkdir()
            enabled = name != 'disabled'
            chrome = CHROME
            footer = '\nfooter=[{key="base:privacy",label="Privacy",destination="page:privacy"}]' if name != 'missing-privacy' else ''
            if name == 'external-privacy':
                footer = '\nfooter=[{key="base:privacy",label="Privacy",destination={kind="external",url="https://elsewhere.example/privacy/"}}]'
            omitted = {'missing-copy': 'banner-title', 'missing-version': 'consent-version'}.get(name)
            chrome += '\n' + '\n'.join(f'"base:analytics-{key}"={json.dumps(value)}' for key, value in copy.items() if key != omitted)
            parts = ['[composition]\ntheme={package="theme:base"}' + footer, chrome,
                     '[[principals]]\nid="person:writer"\nkind="person"\nname="A Writer"',
                     '[[sites]]\nid="site:feeds"\npublisher="person:writer"\ndeployable=false',
                     '[[brands]]\nid="brand:feeds"\nname="Neutral publication"',
                     '[[brands.publications]]\nsite="site:feeds"\npublic_base_url=' + json.dumps(args.base_url) + '\nauthored=[{source="source:content",target="authored"}]',
                     'processing={analytics={enabled=' + str(enabled).lower() + ',provider="google-analytics"' + (',measurement_id="G-EXAMPLE"' if enabled else '') + '}}',
                     '[brands.publications.machine]\nweb_manifest={enabled=true}']
            parts.append('[composition.capabilities]\n"publication.analytics/v1"=' + ('{state="enabled",provider={kind="gazette",provider="google-analytics-client"},requirement="required"}' if enabled else '{state="disabled"}'))
            for identity, root in [('source:content', content), ('source:base', BASE)]:
                parts.append(f'[[sources]]\nid="{identity}"\nlocation={{kind="filesystem",root={json.dumps(str(root))}}}')
            parts += [f'[[sources]]\nid="source:sdk"\nlocation={{kind="included-filesystem",root={json.dumps(str(sdk.parent))},include={json.dumps(sdk_inputs)}}}',
                      '[composition.plugins]\n' + json.dumps(sdk_package) + '={state="enabled"}',
                      '[[plugin_packages]]\npackage=' + json.dumps(sdk_package) + '\nsource="source:sdk"\nmanifest=' + json.dumps(sdk.name),
                      '[[theme_packages]]\npackage="theme:base"\nsource="source:base"\nmanifest="presentation.toml"',
                      '[composition.resources]']
            for identity, filename, use in [('stylesheet:base-tokens', 'base.css', 'site'), ('stylesheet:physics', 'physics.css', 'site'), *SHELL_RESOURCES, ('module:analytics-sdk', 'analytics-sdk.js', 'dependency'), ('module:analytics-consent', 'analytics-consent.js', 'site')]:
                owner = '{kind="plugin",package=' + json.dumps(sdk_package) + '}' if identity == 'module:analytics-sdk' else '{kind="theme",package="theme:base"}'
                parts.append(f'"{identity}"={{state="enabled",resource={{owner={owner},resource="{identity}"}},output="/assets/{filename}",use="{use}"}}')
            result = run(args.gazette, ['render-site', '--local', '--site', 'site:feeds', '--graph-output', 'graph/index.html', '--output-parent', str(stages)], '\n'.join(parts))
            output = Path(result['directory'])
            if args.keep:
                print(f'{name}: {output}')
            parsed = Consent((output / 'index.html').read_text())
            active = name == 'enabled'
            expected_depth = ['25', '50', '75', '100'] if enabled else []
            assert parsed.depth == expected_depth, f'{name}: article milestones match the capability'
            screening = Consent((output / 'screening/index.html').read_text())
            assert screening.depth == [], f'{name}: landings have no reading milestones'
            assert Consent((output / 'listing/index.html').read_text()).depth == [], f'{name}: listings have no reading milestones'
            assert Consent((output / 'privacy/index.html').read_text()).depth == [], f'{name}: utility pages have no reading milestones'
            assert len(screening.media) == 1 and screening.media[0]['data-analytics-video'] == 'page:screening#component-1'
            assert len(parsed.fields) == int(active), name
            assert len(parsed.banners) == int(active), name
            runtime = [script for script in parsed.scripts if script.get('src', '').endswith('/analytics-consent.js')]
            if len(runtime) != int(enabled):
                failures.append(f'{name}: expected {int(enabled)} consent script, found {len(runtime)}')
            graph = Consent((output / 'graph/index.html').read_text())
            assert not graph.fields and not graph.binding and not graph.banners, 'identity-less graph must not invent analytics coordinates'
            assert not any(script.get('src', '').endswith('/analytics-consent.js') for script in graph.scripts), 'identity-less graph must not activate analytics'
            assert not any(script.get('src', '').startswith('https://www.googletagmanager.com') for script in parsed.scripts)
            if active:
                assert 'hidden' in parsed.fields[0], 'controls must await working JavaScript'
                assert 'hidden' in parsed.banners[0], 'the first-visit choice requires working Settings'
                assert [item['data-analytics-choice'] for item in parsed.choices] == ['allow', 'decline']
                assert all(item['class'] == 'control control--secondary' for item in parsed.choices)
                assert len(parsed.settings) == 2, 'the notice and header open the same Settings dialog'
                assert [tag for tag, _ in parsed.settings] == ['button', 'a']
                assert all(item.get('aria-haspopup') == 'dialog' for _, item in parsed.settings)
                assert parsed.settings[1][1]['href'] == '#analytics-description'
                explanation = parsed.banner_paragraphs[0]
                assert explanation["text"].strip().startswith(copy["description"])
                assert explanation["links"] == [args.base_url + "privacy/", "#analytics-description"], explanation
                assert [item['value'] for item in parsed.inputs] == ['allow', 'decline']
                assert 'checked' in parsed.inputs[1]
                assert json.loads(parsed.binding) == {'binding': {'contract': 'publication-analytics-v1', 'measurement_id': 'G-EXAMPLE'}, 'consentVersion': 'initial', 'publicPageUrl': args.base_url, 'coordinates': {'site': 'site:feeds', 'content': 'page:home'}}
                privacy_links = [link.get('href') for link in parsed.links if link.get('href') == args.base_url + 'privacy/']
                assert len(privacy_links) == 3, 'Settings, notice and footer each link to the privacy page'
            else:
                assert not parsed.binding and not parsed.inputs and not parsed.choices
        assert not failures, '; '.join(failures)
        print('PASS: SDK and consent controls, article-only depth, native media identity, privacy links and no provider script in HTML')
        if args.keep:
            print(f'Browser specimens: {work}')
    finally:
        if not args.keep:
            shutil.rmtree(work)


if __name__ == '__main__':
    main()

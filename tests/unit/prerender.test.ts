import { renderJapaneseLanding, renderLanding } from '../../src/prerender'

test('renderLanding produces HTML with key marketing sections', () => {
  const html = renderLanding()
  expect(html).toContain('What is Linger?')
  expect(html).toContain('login-screen')
  expect(html).toContain('Features')
  expect(html).toContain('Data')
  expect(html).toContain('Google Drive')
})

test('renderLanding output is non-empty and contains the landing wrapper and landmarks', () => {
  const html = renderLanding()
  expect(html.length).toBeGreaterThan(1000)
  expect(html).toContain('<div class="landing">')
  expect(html).toContain('<main>')
  expect(html).toContain('<footer class="landing-footer">')
  expect(html).toContain('journaling')
  expect(html).toContain('plain-text')
  expect(html).toContain('href="#screenshots"')
  expect(html).toContain('href="#about"')
  expect(html).toContain('href="#top"')
  expect(html).toContain('passkey-primary')
  expect(html).toContain('Get started with a Google account')
  expect(html).toContain('Already have a passkey?')
})

test('prerenders Japanese content and links both ways between the two public pages', async () => {
  const { markup } = await renderJapaneseLanding()
  expect(markup).toContain('Linger とは？')
  expect(markup).toContain('Linger は本当に無料ですか？')
  expect(markup).toContain('<a href="/" lang="en"')
  expect(renderLanding()).toContain('<a href="/ja/" lang="ja"')
})

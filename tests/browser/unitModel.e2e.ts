import { expect, test } from '@playwright/test'

// The sim is a Home: two cameras, 30 pods on three columns. Every test leaves it that way for the specs after it.
test.afterEach(async ({ request }) => {
  await request.patch('/api/pods/22', { data: { plant: null, status: 'empty' } })
  await request.post('/api/unit/model', { data: { model: 'home_3' } })
})

test('Settings sets the unit up as a Studio, and Grow and Cameras follow', async ({ page }) => {
  await page.goto('/settings')
  const model = page.getByLabel('Gardyn model')
  // Nothing is applied by opening the page: the list only shows the model the hardware suggests.
  await expect(model).toHaveValue('home_3')
  await expect(page.getByTestId('model-suggested')).toContainText('Suggested because the unit has')
  expect((await (await page.request.get('/api/unit')).json()).layout.pods).toBe(30)

  await model.selectOption('studio_2')
  await expect(page.getByTestId('model-sets')).toContainText('16 pods on 2 columns · 1 camera, rotated 90°')
  await expect(page.getByTestId('model-fewer')).toContainText('Pods 17–30 will be removed')
  await page.getByRole('button', { name: 'Use this model' }).click()
  await expect(page.getByText('This unit is set up as a Studio 2.0.')).toBeVisible()

  const unit = await (await page.request.get('/api/unit')).json()
  expect(unit.model.selected).toBe('studio_2')
  expect(unit.cameras).toEqual([{ name: 'upper', rotate: 90 }])
  expect(unit.layout).toEqual({ pods: 16, columns: 2, cameras: [{ name: 'upper', pods: [1, 16] }] })
  expect((await (await page.request.get('/api/system')).json()).system.caps.cameras).toEqual(['upper'])

  await page.goto('/grow?tab=pods')
  await expect(page.getByText('TOWER A · 8 PODS')).toBeVisible()
  await expect(page.getByText('TOWER B · 8 PODS')).toBeVisible()
  await expect(page.getByText(/TOWER C/)).toHaveCount(0)

  await page.goto('/cameras')
  await expect(page.getByTestId('camera-upper')).toContainText('Upper · pods 1–16')
  await expect(page.getByTestId('camera-lower')).toHaveCount(0)

  await page.goto('/analysis')
  await expect(page.getByText('pods 1–16')).toBeVisible()
  await expect(page.getByRole('tablist', { name: 'Camera' })).toHaveCount(0)

  // The planner opens on the unit's own tower, and can still plan for the other.
  await page.goto('/plan')
  await expect(page.getByRole('tab', { name: 'Studio · 16' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('High 5')).toBeVisible()
  await expect(page.getByText('Low 2')).toBeVisible()
})

test('a pod that still holds a plant keeps the tower its size', async ({ page }) => {
  await page.request.patch('/api/pods/22', { data: { plant: 'Mint', status: 'growing' } })
  await page.goto('/settings')
  await page.getByLabel('Gardyn model').selectOption('studio_2')
  await page.getByRole('button', { name: 'Use this model' }).click()
  await expect(page.getByText('Studio 2.0 has 16 pods, and pod 22 still holds something. Empty it on the Grow page first.')).toBeVisible()
  const unit = await (await page.request.get('/api/unit')).json()
  expect(unit.layout.pods).toBe(30)
  expect(unit.model.selected).not.toBe('studio_2')
})

test('Other opens its own options and sets them', async ({ page }) => {
  await page.goto('/settings')
  await page.getByLabel('Gardyn model').selectOption('other')
  const other = page.getByTestId('model-other')
  await other.getByRole('tab', { name: 'One', exact: true }).click()
  await other.getByLabel('Upper camera rotation').selectOption('180')
  await other.getByRole('tab', { name: '2', exact: true }).click()
  for (let i = 0; i < 10; i++) await other.getByRole('button', { name: 'Decrease Pods' }).click()
  await page.getByRole('button', { name: 'Use this model' }).click()
  await expect(page.getByText('This unit is set up as a unit of its own.')).toBeVisible()
  const unit = await (await page.request.get('/api/unit')).json()
  expect(unit.model.selected).toBe('other')
  expect(unit.cameras).toEqual([{ name: 'upper', rotate: 180 }])
  expect(unit.layout).toEqual({ pods: 20, columns: 2, cameras: [{ name: 'upper', pods: [1, 20] }] })
  await page.goto('/grow?tab=pods')
  await expect(page.getByText('TOWER B · 10 PODS')).toBeVisible()
  await expect(page.getByText(/TOWER C/)).toHaveCount(0)
})

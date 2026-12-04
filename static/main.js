/*
 * 密码门表单的行为。
 *
 * 流程：生成一次性盐 → 向 password gate 索要信封 → 用密码在本地解出
 * Web 构建的 launch token → 带着 token 跳到根路径，把 token 交给 Web 构建自己的鉴权。
 *
 * 密码从不离开这个页面：发出去的只有盐，收回来的是用该密码加密的数据。
 */

(function () {
	var form = document.getElementById('login')
	var field = document.getElementById('password')
	var button = document.getElementById('submit')
	var errorBox = document.getElementById('error')
	var statusBox = document.getElementById('status')

	var config = window.__GATE_CONFIG__ || {}
	var iterations = config.iterations
	var secure = config.secure === true

	function say(message) { errorBox.textContent = message }
	function status(message) { statusBox.textContent = message }

	form.addEventListener('submit', async function (event) {
		event.preventDefault()
		var password = field.value
		if (password === '') { say('请输入密码'); return }
		say('')
		button.disabled = true
		status('正在请求信封…')
		try {
			var salt = crypto.getRandomValues(new Uint8Array(16))
			var query = '?salt=' + encodeURIComponent(B64.encode(salt)) + '&iterations=' + iterations
			var response = await fetch('api/envelope' + query, {
				credentials: 'omit',
				headers: { 'accept': 'application/json' },
			})
			if (!response.ok) throw new Error('服务器拒绝了信封请求（' + response.status + '）')
			var envelope = await response.json()
			status('正在用密码解密…')
			var token = sealOpen(
				password,
				salt,
				B64.decode(envelope.iv),
				B64.decode(envelope.ciphertext),
				B64.decode(envelope.tag),
				envelope.iterations,
			)
			if (token === undefined) {
				button.disabled = false
				status('')
				say('密码不正确')
				return
			}
			status('正在跳转…')
			// 表单在 /login 上，而 Web 构建只在根路径接受 token，
			// 所以这里替换路径而不是保留它。
			var target = new URL('/', location.href)
			target.protocol = secure ? 'https:' : 'http:'
			target.search = ''
			target.hash = ''
			target.searchParams.set('token', token)
			location.replace(target.href)
		} catch (failure) {
			button.disabled = false
			status('')
			say(failure && failure.message ? failure.message : String(failure))
		}
	})
})()

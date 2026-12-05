/* ============================================================
   multiplayer.js — PeerJS star topology + shared hovers
   Load AFTER game.js
   ============================================================ */
'use strict';

const Net = {
    peer: null, myId: null, isHost: false, roomCode: '',
    connections: {}, connected: false,
    remotes: {},
    remoteHovers: {},          // ownerId -> { obj, spawnId, type, tPos, tHeading, tPitch, tRoll, passengerId }
    syncTimer: 0, powerTimer: 0, powerFlushTimer: 0, hoverTimer: 0,
    powerAccum: 0,
    _hoverWasAlive: false,
    kickMenuOpen: false,
    kickMenuEl: null,

    init() { this._injectUI(); },

    /* ---------- LOBBY ---------- */
    hostGame() {
        if (this.peer) return;
        this.roomCode = 'MARS-' + Math.random().toString(36).substring(2, 6).toUpperCase();
        this.peer = new Peer(this.roomCode);
        this.isHost = true;
        this._setStatus('Creating room...');

        this.peer.on('open', (id) => {
            this.myId = id;
            this.connected = true;
            this._setStatus(`<b style="color:#ff7043">ROOM: ${this.roomCode}</b><br>waiting for players...`);
            this._showRoomBadge(this.roomCode);
        });

        this.peer.on('connection', (conn) => {
            this.connections[conn.peer] = conn;
            conn.on('open', () => {
                this._setupConnection(conn);
                try {
                    conn.send({ type: 'baseSync', power: player.power });
                    if (G.state === 'playing') conn.send({ type: 'start' });
                    const st = this._myState();
                    if (st) conn.send({ type: 'sync', from: this.myId, ...st });
                } catch {}
                this._updatePlayerCount();
            });
        });

        this.peer.on('error', (e) => this._setStatus(`Error: ${e.type}`));
    },

    joinGame() {
        if (this.peer) return;
        const code = (prompt('Enter Room Code (e.g. MARS-ABCD):') || '').trim().toUpperCase();
        if (!code) return;
        this.roomCode = code;
        this.peer = new Peer();
        this.isHost = false;
        this._setStatus('Connecting...');

        this.peer.on('open', (id) => {
            this.myId = id;
            const conn = this.peer.connect(code);
            conn.on('open', () => {
                this.connections['host'] = conn;
                this.connected = true;
                this._setupConnection(conn);
                this._setStatus(`<b style="color:#2ecc71">Connected</b> · ROOM: ${code}`);
                this._showRoomBadge(code);
                const st = this._myState();
                if (st) conn.send({ type: 'sync', from: this.myId, ...st });
            });
            conn.on('error', () => this._setStatus('Connection failed'));
        });

        this.peer.on('error', (e) => this._setStatus(`Error: ${e.type}`));
    },

    _setupConnection(conn) {
        const senderId = conn.peer;

        conn.on('data', (data) => {
            if (!data || !data.type) return;
            const from = data.from || senderId;

            // Targeted message — only the intended receiver handles it
            if (data.to && data.to !== this.myId) {
                // Still relay it if we're the host
                if (this.isHost && from !== this.myId) {
                    const target = this.connections[data.to];
                    if (target && target.open) try { target.send({ ...data, from }); } catch {}
                }
                return;
            }

            switch (data.type) {
                case 'kicked':
                    alert('You have been kicked from the server by the Host.');
                    window.location.reload(); // Instantly reboot the game for them
                    break;
                case 'sync': this._handleRemoteSync(from, data); break;
                case 'baseSync': if (!this.isHost && data.power !== undefined) player.power = data.power; break;
                case 'powerAdd': if (this.isHost) player.power = Math.min(100, player.power + (data.amount || 0)); break;
                case 'start': if (!this.isHost && typeof startGame === 'function' && G.state === 'menu') startGame(); break;
                case 'gameOver':
                    // If a client sends a win, the host must relay it and also win.
                    if (this.isHost && from !== this.myId) {
                        this._broadcast({ type: 'gameOver', reason: data.reason });
                        if (data.reason === '__win__' && typeof winGame === 'function') winGame();
                        else if (typeof gameOver === 'function') gameOver(data.reason || 'Mission failed.');
                    }
                    // If client receives game over, show it.
                    if (!this.isHost) {
                        if (data.reason === '__win__' && typeof winGame === 'function') winGame();
                        else if (typeof gameOver === 'function') gameOver(data.reason || 'Mission failed.');
                    }
                    break;

                // ===== HOVER =====
                case 'hoverMove': this._handleHoverMove(from, data); break;
                case 'hoverBoardRequest': this._handleHoverBoardRequest(from, data); break;
                case 'hoverBoardResponse': this._handleHoverBoardResponse(from, data); break;
                case 'hoverKicked': this._handleHoverKicked(from, data); break;
                case 'hoverLeave': this._handleHoverLeave(from, data); break;
            }

            // Broadcast relay (only for non-targeted messages)
            if (this.isHost && from !== this.myId && !data.to) {
                for (const pid in this.connections) {
                    if (pid !== senderId && this.connections[pid].open) {
                        try { this.connections[pid].send({ ...data, from }); } catch {}
                    }
                }
            }
        });

        conn.on('close', () => {
            if (this.remotes[senderId]) {
                scene.remove(this.remotes[senderId].av.group);
                delete this.remotes[senderId];
            }
            this._destroyRemoteHover(senderId);
            // Eject me if I was riding this person's hover
            if (typeof player !== 'undefined' && player.hoverRole === 'passenger' && player.currentHoverId === senderId) {
                if (typeof exitPassengerSeat === 'function') exitPassengerSeat(true);
            }
            delete this.connections[senderId];
            if (!this.isHost && senderId === 'host') this.connected = false;
            this._updatePlayerCount();
        });
    },

    /* ---------- HOVER MESSAGE HANDLERS ---------- */
    _handleHoverMove(ownerId, data) {
        if (ownerId === this.myId) return;

        if (!data.alive) {
            this._destroyRemoteHover(ownerId);
            if (typeof player !== 'undefined' && player.hoverRole === 'passenger' && player.currentHoverId === ownerId) {
                if (typeof exitPassengerSeat === 'function') exitPassengerSeat(true);
            }
            return;
        }

        let r = this.remoteHovers[ownerId];

        // New hover, or owner respawned a different one
        if (!r || r.spawnId !== data.spawnId || r.type !== data.hoverType) {
            if (r) this._destroyRemoteHover(ownerId);
            const obj = buildHover(data.hoverType || 'SS-001');
            obj.spot.intensity = 0;         // save light budget
            obj.glow.visible = false;       // don't add extra ground rings
            obj.group.rotation.order = 'YXZ';
            obj.group.position.set(data.pos.x, data.pos.y, data.pos.z);
            obj.group.rotation.set(data.pitch || 0, data.heading || 0, data.roll || 0);
            scene.add(obj.group);
            this.remoteHovers[ownerId] = {
                obj, spawnId: data.spawnId, type: data.hoverType,
                tPos: new THREE.Vector3(data.pos.x, data.pos.y, data.pos.z),
                tHeading: data.heading || 0,
                tPitch: data.pitch || 0,
                tRoll: data.roll || 0,
                passengerId: data.passengerId || null,
            };
        } else {
            r.tPos.set(data.pos.x, data.pos.y, data.pos.z);
            r.tHeading = data.heading || 0;
            r.tPitch = data.pitch || 0;
            r.tRoll = data.roll || 0;
            r.passengerId = data.passengerId || null;
        }
    },

    _destroyRemoteHover(ownerId) {
        const r = this.remoteHovers[ownerId];
        if (!r) return;
        scene.remove(r.obj.group);
        delete this.remoteHovers[ownerId];
    },

    _handleHoverBoardRequest(from, data) {
        if (data.hoverOwnerId !== this.myId) return;
        if (typeof hv === 'undefined' || !hv.alive) return;

        if (hv.passengerId) {
            this.send({ type: 'hoverBoardResponse', to: from, accepted: false,
                        reason: 'Hover is full', hoverOwnerId: this.myId });
        } else {
            hv.passengerId = from;
            this.send({ type: 'hoverBoardResponse', to: from, accepted: true, hoverOwnerId: this.myId });
            if (typeof toast === 'function') toast('Passenger boarded', 1600);
        }
    },

    _handleHoverBoardResponse(from, data) {
        if (!data.accepted) {
            if (typeof toast === 'function') toast(data.reason || 'Boarding denied', 2000);
            return;
        }
        if (typeof player === 'undefined') return;
        player.hoverRole = 'passenger';
        player.currentHoverId = data.hoverOwnerId;
        player.inHover = true;
        player.av.group.visible = false;
        if (typeof SND !== 'undefined') SND.play('enter');
        if (typeof toast === 'function') toast('Boarded as passenger · press E to exit', 2600);
    },

    _handleHoverKicked(from, data) {
        if (player.hoverRole !== 'passenger' || player.currentHoverId !== data.hoverOwnerId) return;
        if (typeof exitPassengerSeat === 'function') exitPassengerSeat(true);
        if (typeof toast === 'function') toast('Kicked from hover', 2000);
    },

    _handleHoverLeave(from, data) {
        if (data.hoverOwnerId !== this.myId) return;
        if (typeof hv !== 'undefined' && hv.passengerId === from) hv.passengerId = null;
    },

    /* ---------- AUTHORITY ---------- */
    isAuthority() {
        return this.isHost || !this.connected || Object.keys(this.connections).length === 0;
    },
    addPower(amount) {
        if (this.isAuthority()) player.power = Math.min(100, player.power + amount);
        else this.powerAccum += amount;
    },
    notifyGameStart() { if (this.isHost) this._broadcast({ type: 'start' }); },
    notifyGameOver(reason) { if (this.isHost) this._broadcast({ type: 'gameOver', reason }); },

    /* ---------- PER FRAME ---------- */
    update(dt) {
        if (!this.connected) return;

        // Player sync @12Hz
        this.syncTimer += dt;
        if (this.syncTimer >= 1 / 12) {
            this.syncTimer = 0;
            const st = this._myState();
            if (st) this._send({ type: 'sync', from: this.myId, ...st });
        }

        // Power sync
        if (this.isHost) {
            this.powerTimer += dt;
            if (this.powerTimer >= 1 / 8) {
                this.powerTimer = 0;
                this._broadcast({ type: 'baseSync', power: player.power });
            }
        }
        if (!this.isHost && this.powerAccum > 0.01) {
            this.powerFlushTimer += dt;
            if (this.powerFlushTimer >= 0.2) {
                this.powerFlushTimer = 0;
                const amt = this.powerAccum; this.powerAccum = 0;
                this._send({ type: 'powerAdd', amount: amt });
            }
        }

        // Hover sync @20Hz
        if (typeof hv !== 'undefined') {
            if (hv.alive) {
                this.hoverTimer += dt;
                if (this.hoverTimer > 1 / 20) {
                    this.hoverTimer = 0;
                    this._send({
                        type: 'hoverMove',
                        ownerId: this.myId,
                        spawnId: hv.spawnId,
                        hoverType: hv.type || 'SS-001',
                        pos: { x: hv.pos.x, y: hv.pos.y, z: hv.pos.z },
                        heading: hv.heading, pitch: hv.pitch, roll: hv.roll,
                        fuel: hv.fuel, hull: hv.hull, speed: hv.spd || 0,
                        alive: true,
                        passengerId: hv.passengerId || null,
                    });
                }
                this._hoverWasAlive = true;
            } else if (this._hoverWasAlive) {
                this._hoverWasAlive = false;
                this._send({ type: 'hoverMove', ownerId: this.myId, alive: false });
            }
        }

        // Interpolate remote hovers
        const k = Math.min(1, dt * 14);
        for (const id in this.remoteHovers) {
            const r = this.remoteHovers[id];
            const g = r.obj.group;
            g.position.lerp(r.tPos, k);
            if (g.position.distanceTo(r.tPos) > 40) g.position.copy(r.tPos);
            let dh = r.tHeading - g.rotation.y;
            dh = Math.atan2(Math.sin(dh), Math.cos(dh));
            g.rotation.y += dh * k;
            g.rotation.x += (r.tPitch - g.rotation.x) * k;
            g.rotation.z += (r.tRoll - g.rotation.z) * k;
            if (r.obj.flames) r.obj.flames.forEach(f => f.scale.y = 0.55 + Math.random() * 0.35);
            if (r.obj.mainFlame) r.obj.mainFlame.scale.y = 0.4 + Math.random() * 0.3;
            if (r.obj.navL) r.obj.navL.visible = Math.sin(G.time * 5) > 0;
            if (r.obj.navR) r.obj.navR.visible = Math.sin(G.time * 5 + 1.5) > 0;
        }

        // Interpolate remote astronauts
        for (const id in this.remotes) {
            const r = this.remotes[id];
            const p = r.av.group.position;
            p.x += (r.tx - p.x) * k;
            p.y += (r.ty - p.y) * k;
            p.z += (r.tz - p.z) * k;
            if (Math.hypot(r.tx - p.x, r.ty - p.y, r.tz - p.z) > 40) p.set(r.tx, r.ty, r.tz);
            let d = r.try_ - r.av.group.rotation.y;
            d = Math.atan2(Math.sin(d), Math.cos(d));
            r.av.group.rotation.y += d * k;
            r.av.group.visible = !r.dead && !r.inHover;
        }
    },

    _send(data) {
        if (this.isHost) return this._broadcast(data);
        const h = this.connections['host'];
        if (h && h.open) try { h.send(data); } catch {}
    },
    _broadcast(data) {
        for (const pid in this.connections) {
            const c = this.connections[pid];
            if (c.open) try { c.send(data); } catch {}
        }
    },
    send(data) { this._send(data); },

    _myState() {
        if (typeof player === 'undefined') return null;
        return {
            x: player.pos.x, y: player.pos.y, z: player.pos.z,
            ry: player.face, role: player.role, dead: !!player.isDead,
            inHover: !!player.inHover,
            hoverRole: player.hoverRole || null,
        };
    },

    /* ---------- REMOTE ASTRONAUTS ---------- */
    _handleRemoteSync(peerId, data) {
        let r = this.remotes[peerId];
        if (!r) {
            const av = buildAstronaut();
            scene.add(av.group);
            setRoleColor(av, ROLES[data.role || 1].color);
            av.group.position.set(data.x, data.y, data.z);
            av.group.rotation.y = data.ry || 0;

            const cv = document.createElement('canvas'); cv.width = 256; cv.height = 64;
            const cx = cv.getContext('2d');
            cx.fillStyle = 'rgba(10,5,15,0.75)'; cx.fillRect(0, 0, 256, 64);
            cx.strokeStyle = '#ff7043'; cx.lineWidth = 3; cx.strokeRect(2, 2, 252, 60);
            cx.fillStyle = '#ff7043'; cx.font = 'bold 26px monospace';
            cx.textAlign = 'center'; cx.textBaseline = 'middle';
            cx.fillText('P-' + peerId.substring(0, 4), 128, 34);
            const tex = new THREE.CanvasTexture(cv); tex.encoding = THREE.sRGBEncoding;
            const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
            sp.scale.set(6, 1.5, 1); sp.position.set(0, 7.5, 0); av.group.add(sp);

            r = this.remotes[peerId] = {
                av, tx: data.x, ty: data.y, tz: data.z, try_: data.ry || 0,
                role: data.role || 1, dead: !!data.dead, inHover: !!data.inHover,
            };
            this._updatePlayerCount();
        } else {
            r.tx = data.x; r.ty = data.y; r.tz = data.z; r.try_ = data.ry || 0;
            r.dead = !!data.dead;
            r.inHover = !!data.inHover;
            if (data.role !== r.role) {
                r.role = data.role || 1;
                setRoleColor(r.av, ROLES[r.role].color);
            }
        }
    },

    /* ---------- UI ---------- */
        _injectUI() {
        const menu = document.querySelector('#menu .menu-content') ||
                     document.getElementById('menu') ||
                     document.querySelector('.menu-content');
        if (!menu) return;

        // Create the dark background for the Kick Menu
        this.kickMenuEl = document.createElement('div');
        this.kickMenuEl.id = 'kick-menu-overlay';
        this.kickMenuEl.style.cssText = 'display:none; position:fixed; inset:0; background:rgba(10,5,15,0.92); z-index:9999; flex-direction:column; align-items:center; justify-content:center; color:#fff; font-family:"Share Tech Mono",monospace; backdrop-filter: blur(5px); touch-action: auto;';
        document.body.appendChild(this.kickMenuEl);


        const startBtn = document.getElementById('start-btn') || menu.querySelector('button.btn-primary');

        const wrap = document.createElement('div');
        wrap.style.cssText = 'display:flex; gap:.8rem; justify-content:center; flex-wrap:wrap; margin:1rem 0 .4rem;';
        wrap.innerHTML = `<button id="hostBtn" class="btn-primary" style="font-size:.8rem; padding:.6rem 1.4rem;">HOST</button>
                          <button id="joinBtn" class="btn-primary" style="font-size:.8rem; padding:.6rem 1.4rem;">JOIN</button>`;
        const status = document.createElement('div');
        status.id = 'lobby-status';
        status.style.cssText = 'color:#7ff6ff; font-family:"Share Tech Mono",monospace; font-size:.78rem; margin:.4rem 0; min-height:1.1em; text-align:center;';

        if (startBtn && startBtn.parentNode) {
            startBtn.parentNode.insertBefore(wrap, startBtn);
            startBtn.parentNode.insertBefore(status, startBtn);
        } else { menu.appendChild(wrap); menu.appendChild(status); }

        document.getElementById('hostBtn').addEventListener('click', () => this.hostGame());
        document.getElementById('joinBtn').addEventListener('click', () => this.joinGame());

        const hud = document.getElementById('hud');
        if (hud) {
            // 1. Room & Crew Badges
            const badge = document.createElement('div');
            badge.id = 'net-badges';
            badge.style.cssText = 'position:absolute; top:14px; left:50%; transform:translateX(-50%); display:none; gap:8px; font-family:"Share Tech Mono",monospace; font-size:.72rem; z-index:400; pointer-events:none;';
            badge.innerHTML = `<span id="hud-room-code" style="color:#7ff6ff; padding:.2rem .6rem; border:1px solid #7ff6ff; border-radius:3px; letter-spacing:.1em; background:rgba(10,5,15,.7);">ROOM: <b>-</b></span>
                               <span style="color:#ffd24a; padding:.2rem .6rem; border:1px solid #ffd24a; border-radius:3px; letter-spacing:.1em; background:rgba(10,5,15,.7);">CREW: <b id="net-crew-count">1</b></span>`;
            hud.appendChild(badge);
            
                        // 2. Mobile / Touch Kick Button (Only visible to Host)
            const mobileKickBtn = document.createElement('button');
            mobileKickBtn.id = 'net-mobile-kick-btn';
            mobileKickBtn.innerText = 'KICK';
            // Styled to match the CREW/ROOM badges exactly
            mobileKickBtn.style.cssText = 'display:none; color:#ff4d4d; padding:.2rem .6rem; border:1px solid #ff4d4d; border-radius:3px; letter-spacing:.1em; background:rgba(10,5,15,.7); font-family:"Share Tech Mono",monospace; font-size:.72rem; cursor:pointer; pointer-events:auto; touch-action:manipulation; box-shadow: 0 0 8px rgba(255,77,77,0.4);';
            
            // Append to the badge container instead of the HUD directly!
            badge.appendChild(mobileKickBtn);

            mobileKickBtn.addEventListener('click', () => this.toggleKickMenu());
            mobileKickBtn.addEventListener('touchstart', (e) => { e.preventDefault(); this.toggleKickMenu(); });

            // 3. PC Keyboard Listener (K to open, 1-9 to kick)
            window.addEventListener('keydown', (e) => {
                if (this.isHost && G.state === 'playing' && !this.kickMenuOpen && e.code === 'KeyK') {
                    this.toggleKickMenu();
                    return;
                }

                if (this.kickMenuOpen) {
                    if (e.code === 'KeyK' || e.code === 'Escape') {
                        this.toggleKickMenu();
                        return;
                    }
                    
                    const match = e.code.match(/^Digit([1-9])$/);
                    if (match) {
                        const idx = parseInt(match[1]) - 1;
                        const ids = Object.keys(this.remotes);
                        if (idx >= 0 && idx < ids.length) {
                            this._doKick(ids[idx]);
                        }
                    }
                }
            });
            
            this._updatePlayerCount(); 
        }
    },
            toggleKickMenu() {
        this.kickMenuOpen = !this.kickMenuOpen;
        if (!this.kickMenuOpen) {
            this.kickMenuEl.style.display = 'none';
            if (typeof lockMouse === 'function') lockMouse();
            return;
        }

        // Open menu
        document.exitPointerLock(); 
        this.kickMenuEl.style.display = 'flex';
        
        const ids = Object.keys(this.remotes);
        let html = `<h2 style="color:#e74c3c; letter-spacing:.2em; margin-bottom:20px; font-family:'Orbitron',sans-serif; text-align:center;">KICK OPERATOR</h2>`;
        
        if (ids.length === 0) {
            html += `<p style="color:#aaa; font-size:1.2rem; text-align:center; margin-bottom:20px;">No other players connected.</p>`;
        } else {
            ids.forEach((id, i) => {
                html += `
                <div class="kick-row" data-id="${id}" style="margin:12px 0; font-size:1.5rem; cursor:pointer; padding:10px 20px; background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.1); border-radius:8px; text-align:center; width:80%; max-width:300px; transition:background 0.2s;">
                    <span style="color:#ffd24a">[${i+1}]</span> P-${id.substring(0,4)}
                </div>`;
            });
        }
        
        // THIS TEXT NOW ALWAYS SHOWS
        html += `<p style="margin-top:30px; color:#7ff6ff; font-size:.9rem; text-align:center; line-height: 1.6;">Tap name to kick, or press number key.<br>Press <b>[K]</b> or <b>[ESC]</b> to cancel.</p>`;
        
        this.kickMenuEl.innerHTML = html;

        // Attach touch/click events for mobile
        this.kickMenuEl.querySelectorAll('.kick-row').forEach(row => {
            const handleKick = (e) => {
                e.preventDefault();
                e.stopPropagation(); // Prevents closing the menu when clicking the row
                this._doKick(row.dataset.id);
            };
            row.addEventListener('click', handleKick);
            row.addEventListener('touchstart', handleKick, { passive: false });
        });

        // NEW: Click anywhere on the dark background to close
        this.kickMenuEl.onclick = (e) => {
            if (e.target === this.kickMenuEl) { // Only close if clicking the background, not the rows
                this.toggleKickMenu();
            }
        };
    },

    _doKick(targetId) {
        if (!this.connections[targetId]) return;
        
        this.connections[targetId].send({ type: 'kicked' });
        setTimeout(() => this.connections[targetId].close(), 100);
        
        if (typeof toast === 'function') toast(`Kicked P-${targetId.substring(0,4)}`, 2000);
        
        this.toggleKickMenu(); // Close menu
    },
    _setStatus(html) { const el = document.getElementById('lobby-status'); if (el) el.innerHTML = html; },
    _showRoomBadge(code) {
        const b = document.getElementById('net-badges'); if (b) b.style.display = 'flex';
        const rc = document.getElementById('hud-room-code'); if (rc) rc.innerHTML = `ROOM: <b>${code}</b>`;
    },
            _updatePlayerCount() {
        const el = document.getElementById('net-crew-count');
        if (el) el.textContent = 1 + Object.keys(this.remotes).length;
        
        const kickBtn = document.getElementById('net-mobile-kick-btn');
        if (kickBtn) {
            const showKick = this.isHost && Object.keys(this.remotes).length > 0 && G.state === 'playing';
            kickBtn.style.display = showKick ? 'inline-block' : 'none';
        }
    },
};

window.Net = Net;
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => Net.init());
else Net.init();
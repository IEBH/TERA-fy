import {chunk} from 'lodash-es';
import {doc as FirestoreDocRef, getDoc as FirestoreGetDoc} from 'firebase/firestore';
import Syncro from './syncro.js';
import SyncroEntities from './entities.js';


/**
* @class SyncroKeyed
* TERA Isomorphic SyncroKeyed class
* Collate a single (potentially very large) single Syncro object by splitting it across multiple Syncros
* This makes the assumption that the Syncro content is a large object collection of objects - a keyed map collection
* The original impetus is to allow TERA citation libraries to be held in a Syncro object and flushed back to Supabase when editing has completed
*/
export default class SyncroKeyed extends Syncro {

	/**
	* Config used by this instance to configure behaviour
	*
	* @type {Object}
	* @property {Number} maxKeys The maximum number of keys a member can contain before needing to add a member
	*/
	keyedConfig = {
		maxKeys: 2,
	};


	/**
	* Various storage about keyed path
	*/
	keyedPath = {
		getKey(path, index) {
			return path + '_' + index;
		},
	};


	/**
	* Member Syncros which form part of this meta Syncro
	*
	* @type {Array<Syncro>}
	*/
	members = [];


	/**
	* Instance constructor
	*
	* @param {String} path Mount path for the Syncro. Should be in the form `${ENTITY}::${ID}(::${RELATION})?_*` (must contain a '*' operator)
	* @param {Object} [options] Additional instance setters (mutates instance directly)
	*/
	constructor(path, options) {
		super(path, options);

		if (!/\*/.test(path)) throw new Error('SyncroKeyed paths must contain at least one asterisk as an object pagination indicator');

		const {prefix, suffix} = /^(?<prefix>.+)\*(?<suffix>.*)$/.exec(path).groups;
		this.keyedPath.getKey = (path, index) => `${prefix}${index}${suffix}`;
	}


	/**
	* Destroy all Syncro members
	*
	* @returns {Promise} A promise which resolves when the operation has completed
	*/
	async destroy() {
		this.debug('Destroy!');
		await Promise.all(
			this.members.map(member =>
				member.destroy()
			)
		);

		this.members = [];
		return [];
	}


	/**
	* Mount this SyncroKeyed instance
	* i.e. Fetch all members and mount them locally creating a Proxy
	*
	* @returns {Promise<Syncro>} A promise which resolves as this SyncroKeyed instance when completed
	*/
	mount() {
		const {entity, id, relation, fsCollection, fsId} = Syncro.pathSplit(this.path, {allowAsterisk: true});

		return Promise.resolve()
			.then(()=> new Promise(resolve => { // Mount all members by looking for similar keys
				this.members = []; // Reset member list

				const seekMember = async index => {
					const memberId = fsId.replace('*', ''+index);
					this.debug('Seek keyedMember', fsCollection, '#', memberId);

					const docRef = FirestoreDocRef(Syncro.firestore, fsCollection, memberId);

					const doc = await FirestoreGetDoc(docRef);
					if (doc.exists()) { // Found a matching entry
						// Expand member lookup with the new member by its numeric index
						await this.keyedMembersExpand(index);

						// Queue up next member fetcher
						setTimeout(()=> seekMember(index+1));
					} else { // Likely reached end of possible members
						resolve();
					}
				};

				seekMember(0); // Look for first member
			}))
			.then(async ()=> { // No members? Go fetch at least one and populate the initial (missing) state
				if (this.members.length > 0) return;

				// Create at least one member in the registry
				await this.keyedMembersExpand(0);

				this.debug('Populate initial SyncroKeyed state');

				// Extract base data + add document and return new hook
				const entityKey = entity;
				if (!SyncroEntities[entityKey]) throw new Error(`Unknown Sync entity "${entity}"`);

				// Go fetch the initial state object
				const state = await SyncroEntities[entityKey].initState({
					HYPERDRIVE: Syncro.db,
					supabasey: Syncro.supabasey,
					id, relation,
				});

				await this.keyedAssign(state);
			})
			.then(()=> { // Create the reactive
				const reactive = this.getReactive(this.proxy());
				this.value = reactive.doc;
			})
			.then(()=> this)
	}


	/**
	* Return a Proxy which will map setter/getter actions to their correct member
	*
	* @returns {Proxy} A proxy of all combined members
	*/
	proxy() {
		return new Proxy(this, {
			// Return the full list of keys
			ownKeys(target) {
				return target.members.flatMap(m => Object.keys(m.value || {}));
			},

			// Describe member keys as enumerable so Object.keys() / Object.entries() / cloneDeep() can see them
			getOwnPropertyDescriptor(target, prop) {
				const targetMember = target.members.find(m => m.value && prop in m.value);
				return targetMember
					? {enumerable: true, configurable: true, writable: true, value: targetMember.value[prop]}
					: undefined;
			},

			// Return if we have a lookup key
			has(target, prop) {
				// Ensure m.value exists before checking property
				return target.members.some(m => m.value && prop in m.value);
			},

			// Scope through members until we get a hit on the key
			get(target, prop) {
				const targetMember = target.members.find(m => m.value && prop in m.value);
				// Access value via targetMember.value if found
				return targetMember ? targetMember.value[prop] : undefined;
			},

			// Set the member key if one already exists, otherwise overflow onto the next member
			set(target, prop, value) {
				const targetMember = target.members.find(m => m.value && prop in m.value);
				if (targetMember && targetMember.value) {
					targetMember.value[prop] = value;
				} else {
					target.keyedSet(prop, value)
						.catch(e => target.debugError(`Failed to set key "${String(prop)}"`, e));
				}
				return true; // Proxy set must return boolean
			},

			// Remove a key
			deleteProperty(target, prop) {
				const targetMember = target.members.find(m => m.value && prop in m.value);
				if (targetMember && targetMember.value) {
					delete targetMember.value[prop];
					return true; // Indicate success
				}
				return false; // Indicate key not found or failure
			},
		});
	}


	/**
	* Flush all member states
	*
	* @param {Object} [options] Additional options to mutate behaviour
	* @param {Boolean} [options.destroy=false] Instruct the server to also dispose of the Syncro state
	*
	* @returns {Promise} A promise which resolves when the operation has completed
	*/
	async flush(options) {
		const settings = {
			destroy: false,
			...options,
		};

		await Promise.all(
			this.members.map(member =>
				member.flush({
					destroy: settings.destroy,
				})
			)
		);

		if (settings.destroy) await this.destroy();
	}


	/**
	* Set a given key against the next available member
	* This will either pick the next available member with keys below `config.maxKeys` or extend the member array and append to it
	*
	* @param {String} key The key to set
	* @param {*} value The value to set
	*
	* @returns {Promise<*>} A promise which resolves when the operation has completed with the set value
	*/
	async keyedSet(key, value) {
		let hasRoom = m => m.value && Object.keys(m.value).length < this.keyedConfig.maxKeys;
		const candidateMember = this.members.find(hasRoom);
		if (candidateMember?.value) {
			candidateMember.value[key] = value;
			return value;
		} else { // No candidate - queue behind any in-flight expansion so concurrent sets cannot expand onto the same index
			let op = Promise.resolve(this._expanding)
				.then(()=> this.members.find(hasRoom) // Re-check as a prior expansion may have made room
					|| this.keyedMembersExpand().then(()=> this.members.at(-1))
				)
				.then(member => {
					if (!member?.value) throw new Error('Failed to expand members or new member has no value object');
					if (!hasRoom(member)) throw new Error(`Need to append key "${key}" but newly added member (offset #${this.members.length-1}) has size of ${Object.keys(member.value).length}, exceeding maxKeys ${this.keyedConfig.maxKeys}`);

					member.value[key] = value;
					return value;
				});

			this._expanding = op.catch(()=> {}); // A failed set must not block later ones
			return op;
		}
	}


	/**
	* Tail of the pending member expansion chain
	*
	* @see keyedSet()
	* @type {Promise}
	*/
	_expanding;


	/**
	* Assign an entire in-memory object to members
	* This can be thought of as the optimized equivalent of Object.assign()
	* Use this when merging large objects as it can make optimizations
	*
	* @param {Object} state The value to merge
	*/
	async keyedAssign(state) {
		// Can we assume we have a blank state - this speeds up existing key checks significantly
		// Ensure members[0] and its value exist
		const isBlank = this.members.length === 1 && this.members[0]?.value && Object.keys(this.members[0].value).length === 0;

		if (isBlank) {
			const chunks = chunk(Object.entries(state), this.keyedConfig.maxKeys)
				.map(chunk => Object.fromEntries(chunk));

			// Create missing chunk documents in sequence so members are always appended in index order
			await chunks.reduce((chain, chunk, chunkIndex) => chain
				.then(()=> this.members[chunkIndex] || this.keyedMembersExpand(chunkIndex)),
			Promise.resolve());

			await Promise.all(
				chunks.map(async (chunk, chunkIndex) => {
					this.debug(`Assign chunk #${chunkIndex} content`, {chunk});

					// Create chunk document if its missing
					if (!this.members[chunkIndex]) await this.keyedMembersExpand(chunkIndex);

					// Ensure the member exists and has setFirestoreState method
					const member = this.members[chunkIndex];
					if (member && typeof member.setFirestoreState === 'function') {
						await member.setFirestoreState(chunk, {method: 'set'});
					} else {
						console.warn(`Member at index ${chunkIndex} is missing or does not have setFirestoreState`);
					}
				})
			);

		} else { // Non-blank - call keyedSet() on each key of state, merging slowly
			for (const [key, val] of Object.entries(state)) {
				await this.keyedSet(key, val);
			}
		}
	}


	/**
	* Extend the member pool by one member
	*
	* @param {Number} [index] The index to use when expanding, if omitted the next index offset is used
	* @returns {Promise} A promise which resolves when the operation has completed
	*/
	async keyedMembersExpand(index) {
		index = index ?? this.members.length; // Use provided index or next available slot
		if (this.members[index]) {
			// If member already exists (e.g., during initial seek), just ensure it's mounted.
			this.debug(`keyedMembersExpand called for existing index ${index}, ensuring mounted.`);
			if (!this.members[index].value) { // If it exists but isn't mounted somehow
				await this.members[index].mount({initialState: {}});
			}
			return; // Exit if member already exists
		}

		const syncroPath = this.keyedPath.getKey(this.path, index);
		const {fsCollection, fsId} = Syncro.pathSplit(syncroPath, {});
		this.debug('Expand SyncroKeyed size to index=', index);

		// Create a new Syncro member, inheriteing some details from this parent item
		const syncro = new Syncro(`${fsCollection}::${fsId}`, {
			debug: this.debug,
			getReactive: this.getReactive,
		});

		// Wait for mount to complete
		await syncro.mount({
			initialState: {}, // Force initial state to empty object so we don't get stuck in a loop
		});

		// Insert at the correct index if specified, otherwise push
		if (index < this.members.length) {
			this.members.splice(index, 0, syncro);
		} else {
			this.members.push(syncro);
		}
	}

}
